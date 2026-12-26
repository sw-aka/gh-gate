import SwiftUI

/// First-run setup: what gh-gate needs, the service and command, how agents get access, and a
/// harmless test. Stays in the sidebar, so every part can be checked or undone later.
struct SetupView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var setup: SetupModel
    @ObservedObject var startup: StartupSettings
    @State private var sandboxed = DemoOptions.sandboxed

    var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    header
                    SectionTitle(text: "This Mac")
                    Card { VStack(alignment: .leading, spacing: 10) { git; Divider(); gh; Divider(); account } }
                    SectionTitle(text: "gh-gate")
                    Card { VStack(alignment: .leading, spacing: 10) { service; Divider(); command; Divider(); notifications; Divider(); atLogin } }
                    SectionTitle(text: "Your agents")
                    agents
                    SectionTitle(text: "Try it")
                    Card { test }.id("end")
                }
                .padding(20)
            }
            .onAppear {
                setup.refreshIfDue(); model.checkLocal()
                if DemoOptions.scrollToEnd { DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { scroll.scrollTo("end", anchor: .bottom) } }
            }
        }
        .navigationTitle("Setup")
        .navigationSubtitle("")
        // The user may have installed something or signed in with Terminal meanwhile.
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in setup.refreshIfDue() }
        .sheet(isPresented: Binding(get: { setup.preview != nil }, set: { if !$0 { setup.preview = nil } })) {
            if let preview = setup.preview { GuardrailSheet(setup: setup, plan: preview.plan, on: preview.on) }
        }
    }

    private var header: some View {
        HStack(spacing: 14) {
            Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 56, height: 56).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(setup.ready ? "gh-gate is ready" : "Set up gh-gate").font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                Text("Agents can read public repositories. To change something, or to read a private repository, they ask here first, and nothing happens until you approve.")
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // MARK: Requirements

    private var git: some View {
        SetupRow(state: setup.state(.git), title: "Git",
                 caption: setup.state(.git) == .needed ? "Comes with Apple\u{2019}s free Command Line Tools." : "gh-gate uses it to check and publish branches.") {
            if setup.state(.git) == .needed {
                Button("Install\u{2026}") { NSWorkspace.shared.open(URL(fileURLWithPath: "/System/Library/CoreServices/Install Command Line Developer Tools.app")) }
                    .glassButton().disabled(model.isDemo).accessibilityHint("Opens Apple\u{2019}s installer for the Command Line Tools")
            }
        }
    }

    private var gh: some View {
        SetupRow(state: setup.state(.gh), title: "GitHub CLI",
                 caption: setup.requirements?.ghOutdated == true ? "Your GitHub CLI is too old. Update it to 2.57.0 or later, for example with \u{201C}brew upgrade gh\u{201D}."
                                                      : setup.state(.gh) == .needed ? "Download the macOS installer from cli.github.com, or run \u{201C}brew install gh\u{201D}."
                                                      : "gh-gate sends approved changes with GitHub\u{2019}s own tool, gh.") {
            if setup.state(.gh) == .needed {
                Button("Get gh\u{2026}") { NSWorkspace.shared.open(URL(string: "https://cli.github.com")!) }.glassButton().accessibilityHint("Opens cli.github.com")
            }
        }
    }

    private var account: some View {
        SetupRow(state: setup.state(.account), title: "GitHub account",
                 caption: setup.requirements?.account.map { "Signed in as \($0). Approved changes are made with this account." }
                    ?? setup.requirements?.unconfirmedAccount.map { "gh could not confirm the login for \($0). If you are offline, this is normal. Otherwise sign in again." }
                    ?? "Approved changes are made with your account. gh keeps the login in your keychain; gh-gate never sees the password. GitHub also asks for access to workflows, which pushes that change GitHub Actions files need.",
                 problem: setup.problems[.account]) {
            if setup.signingIn {
                Button("Cancel") { setup.cancelSignIn() }.glassButton()
            } else if setup.state(.account) == .needed {
                Button("Sign In\u{2026}") { setup.startSignIn() }.glassButton().disabled(setup.state(.gh) != .done)
            }
        } more: {
            if setup.signingIn {
                if let code = setup.signInCode {
                    HStack(spacing: 12) {
                        Text(code).font(.system(.title2, design: .monospaced).weight(.semibold))
                            // Not selectable: VoiceOver reading a selectable text with a label of its own crashes the app.
                            .accessibilityLabel("One-time code \(SetupModel.spelled(code))")
                        Button("Copy Code and Open GitHub") {
                            copyText(code); NSWorkspace.shared.open(GitHubSignIn.page)
                        }.buttonStyle(.glassProminent)
                    }
                    Text("Enter this code on GitHub. Only use a code you see here.").font(.callout).foregroundStyle(.secondary)
                } else {
                    HStack { ProgressView().controlSize(.small); Text("Asking GitHub for a code\u{2026}").foregroundStyle(.secondary) }
                }
            }
        }
    }

    // MARK: Service and command

    private var service: some View {
        let caption: String, status = model.status(of: model.local.id), stopped = setup.installed && setup.serviceWorks == false
        // The same words as on the page of this Mac: a service that runs but does not answer is restarted.
        let unanswered = stopped && status.phase == .reconnecting, start = isElsewhere ? "Repair" : unanswered ? "Restart" : "Start"
        switch setup.kind {
        case .bundled where unanswered, .source where unanswered: caption = "It runs but has not answered yet. On a busy Mac a start can take a minute. Restart it if this stays."
        case .bundled where stopped, .source where stopped: caption = "Set up, but it is not running. Agents cannot send requests until you start it. If it does not keep running, choose Show Service Log on the page of this Mac."
        case .bundled: caption = "Runs in the background from this app and only accepts connections from your user account on this Mac."
        case .source where setup.sourceProblem != nil: caption = setup.sourceProblem ?? ""
        case .source: caption = "Installed from source. This app uses it and never changes it."
        case .elsewhere: caption = "Set up from another place, such as this app\u{2019}s earlier folder. Repair it to run from this copy, if it came from gh-gate.app."
        case .none: caption = "Receives requests from agents and carries out what you approve. It runs in the background from this app. macOS then names \u{201C}Node.js Foundation\u{201D}: that is the copy of Node.js inside gh-gate."
        }
        return SetupRow(state: setup.state(.service), title: "Approval service", caption: caption,
                        problem: setup.problems[.service] ?? (stopped ? setup.sourceProblem ?? (status.error.isEmpty ? nil : status.error) : nil), busy: setup.busy == .service) {
            if stopped || !setup.installed && setup.state(.service) == .needed {
                Button(start) { setup.startService() }.glassButton().disabled(setup.busy != nil)
                    .accessibilityLabel("\(start) the approval service")
            }
        }
    }
    private var isElsewhere: Bool { if case .elsewhere = setup.kind { return true }; return false }

    private var command: some View {
        let caption: String
        switch setup.command {
        case .current: caption = "Agents run gh-gate the way they run gh. It is at ~/.local/bin/gh-gate."
        case .foreign: caption = "~/.local/bin/gh-gate already exists and is not from gh-gate. Move it away first."
        default: caption = "Adds a link at ~/.local/bin/gh-gate. No administrator password is needed."
        }
        return SetupRow(state: setup.state(.command), title: "gh-gate command", caption: caption, problem: setup.problems[.command], busy: setup.busy == .command) {
            if setup.state(.command) == .needed && setup.installed {
                Button("Install") { setup.installCommand() }.glassButton().disabled(setup.busy != nil || setup.command == .foreign)
                    .accessibilityLabel("Install the gh-gate command")
            }
        } more: {
            if setup.command == .current && setup.commandOnPath == false {
                Snippet(text: SetupModel.pathCommand(shell: loginShell()),
                        caption: "New terminals do not look in ~/.local/bin yet. Run this once in Terminal, then restart your agent:")
            }
        }
    }

    private var notifications: some View {
        SetupRow(state: model.notificationsAllowed == true ? .done : .needed, title: "Notifications", caption: "Tells you when an agent asks.") {
            if model.notificationsAllowed == false {
                Button("Open Settings\u{2026}") { openNotificationSettings() }.glassButton().accessibilityLabel("Open notification settings")
            } else if model.notificationsAllowed == nil {
                Button("Allow\u{2026}") { model.requestNotificationPermission() }.glassButton().accessibilityLabel("Allow notifications")
            }
        }
    }

    private var atLogin: some View {
        SettingRow(title: "Launch at login", caption: "Shows new requests in the menu bar and as notifications. Without it the approval service still starts when you log in: agents can ask and your automatic approval rules work, but you see no notifications until you open gh-gate.") {
            Toggle("Launch at login", isOn: Binding(get: { startup.enabled }, set: { startup.setEnabled($0) })).labelsHidden().toggleStyle(.switch)
        }
    }

    // MARK: Agents

    @ViewBuilder private var agents: some View {
        Card {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("How do your agents run?").font(.body.weight(.medium))
                    Spacer()
                    Picker("How do your agents run?", selection: $sandboxed) {
                        Text("Without a sandbox").tag(false)
                        Text("In a sandbox").tag(true)
                    }.pickerStyle(.segmented).labelsHidden().fixedSize()
                }
                Divider()
                if sandboxed { sandbox } else { guardrail }
            }
        }
    }

    private var guardrail: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("The guardrail teaches your agent to use gh-gate and blocks the direct routes: gh writes, git push and the GitHub API. Reading GitHub keeps working.")
                .fixedSize(horizontal: false, vertical: true)
            Label("A guardrail is not a security boundary. An agent without a sandbox runs as you and can get around it. For real enforcement, use a sandbox.", systemImage: "exclamationmark.triangle.fill")
                .foregroundStyle(.secondary).font(.callout).labelStyle(WarningLabel()).fixedSize(horizontal: false, vertical: true)
            if !setup.installed {
                Text("Start the approval service first.").font(.callout).foregroundStyle(.secondary)
            } else {
                ForEach(setup.agents) { agent in
                    Divider()
                    let step = SetupStep.guardrail(agent.agent)
                    SetupRow(state: agent.state == "on" ? .done : .needed, title: agent.name,
                             caption: agent.state == "on" ? "The guardrail is on for \(agent.place)." : agent.state == "outdated" ? "The guardrail for \(agent.place) needs an update."
                                : agent.state == "unreadable" ? "gh-gate cannot tell whether the guardrail is on."
                                : agent.found ? "The guardrail is off for \(agent.place)." : "Not found on this Mac.",
                             problem: setup.problems[step], busy: setup.busy == step) {
                        HStack {
                            if agent.state == "outdated" { Button("Update\u{2026}") { setup.previewGuardrail(agent.agent, on: true) }.glassButton() }
                            if agent.state == "off" {
                                Button("Turn On\u{2026}") { setup.previewGuardrail(agent.agent, on: true) }.glassButton().accessibilityLabel("Turn on the guardrail for \(agent.name)")
                            } else if agent.state != "unreadable" {
                                Button("Turn Off\u{2026}") { setup.previewGuardrail(agent.agent, on: false) }.glassButton().accessibilityLabel("Turn off the guardrail for \(agent.name)")
                            }
                        }.disabled(setup.busy != nil)
                    } more: {
                        if !agent.notes.isEmpty { ForEach(agent.notes, id: \.self) { Text($0).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) } }
                    }
                }
                if !setup.foldersCertain {
                    Label("gh-gate could not ask your shell where your agents keep their settings. If you moved those folders with CLAUDE_CONFIG_DIR or CODEX_HOME, the ones above are not the ones your agent uses. Turn the guardrail on in Terminal instead: gh-gate guard install --agent claude (or codex)", systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(.secondary).font(.callout).labelStyle(WarningLabel()).fixedSize(horizontal: false, vertical: true)
                }
                Text("gh-gate shows every change before it makes it, and can take it out again.").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    private var sandbox: some View {
        let socket = setup.install.socket
        return VStack(alignment: .leading, spacing: 12) {
            Text("The sandbox must hold the whole agent, let it reach one socket, and keep it away from your GitHub login. That login then stays with gh-gate, so asking you is the only way to change GitHub.")
                .fixedSize(horizontal: false, vertical: true)
            Snippet(text: socket, caption: "Allow this Unix socket, and running gh-gate from this app:")
            Snippet(text: ["~/.config/gh", "~/Library/Keychains", "~/.ssh", (setup.install.state.path as NSString).abbreviatingWithTildeInPath].joined(separator: "\n"),
                    caption: "Keep these out of reach (of the last one, allow only the socket above):")
            Text("The agent needs no GitHub token. It reads through gh-gate: public repositories without asking, private ones after you allow them. The guide has tested settings for nono and Codex, and commands to check yours.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                Button("Open the Guide") { NSWorkspace.shared.open(Project.agentGuide) }.glassButton().accessibilityHint("Opens the project page on GitHub")
                Button("Show the Agent Skill") { NSWorkspace.shared.activateFileViewerSelecting([setup.skill]) }.glassButton().disabled(model.isDemo)
                    .accessibilityHint("Shows the instructions file that teaches an agent to use gh-gate")
            }
        }
    }

    // MARK: Test

    private var waitingTest: PendingItem? { model.pending(for: model.local.id).first { $0.request.operation == "Test request" } }

    private var test: some View {
        let caption: String
        switch setup.test {
        case .idle: caption = "Sends a request the way an agent would. It names no repository and changes nothing on GitHub."
        case .waiting: caption = "Waiting for you. Open the review page and approve or reject it."
        case .undecided: caption = "There was no decision for a while, so this page stopped waiting. Review the request under Requests, or send it again."
        case .approved: caption = "You approved it, and the agent\u{2019}s side got the answer. Everything works."
        case .rejected: caption = "You rejected it, and the agent\u{2019}s side got the answer. Everything works."
        case .failed: caption = "The request did not get through."
        }
        var problem: String? = nil
        if case .failed(let text) = setup.test { problem = text }
        return SetupRow(state: setup.test == .waiting ? .checking : setup.state(.test), title: "Send a test request", caption: caption, problem: problem) {
            if setup.test == .waiting, let item = waitingTest {
                Button("Review\u{2026}") { model.open(item) }.buttonStyle(.glassProminent).accessibilityHint("Opens the review page in your browser")
            } else if setup.test != .waiting {
                Button(setup.test == .idle ? "Send" : "Send Again") { setup.sendTest() }.glassButton().disabled(setup.state(.service) != .done || !model.status(of: model.local.id).live)
                    .accessibilityLabel(setup.test == .idle ? "Send a test request" : "Send another test request")
            }
        }
    }
}

/// One part of setup: a mark for its state, what it is, and its action.
struct SetupRow<Action: View, More: View>: View {
    let state: StepState
    let title: String
    let caption: String
    var problem: String?
    var busy = false
    @ViewBuilder var action: Action
    @ViewBuilder var more: More

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            StepMark(state: busy ? .checking : state).padding(.top, 1)
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .center, spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(title).font(.body.weight(.medium))
                        Text(caption).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityValue(state == .done ? "Done" : state == .checking ? "Checking" : "Not done")
                    Spacer(minLength: 8)
                    action
                }
                if let problem { ProblemText("Problem: \(problem)") }
                more
            }
        }
    }
}

extension SetupRow where More == EmptyView {
    init(state: StepState, title: String, caption: String, problem: String? = nil, busy: Bool = false, @ViewBuilder action: () -> Action) {
        self.init(state: state, title: title, caption: caption, problem: problem, busy: busy, action: action, more: { EmptyView() })
    }
}

/// A shape and a colour for each state, so it does not rest on colour alone.
struct StepMark: View {
    let state: StepState
    var body: some View {
        Group {
            switch state {
            case .checking: ProgressView().controlSize(.small)
            case .needed: Image(systemName: "circle").foregroundStyle(.secondary)
            case .done: Image(systemName: "checkmark.circle.fill").foregroundStyle(Brand.green)
            }
        }
        .font(.title3).frame(width: 22, height: 22).accessibilityHidden(true)
    }
}

private struct WarningLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) { configuration.icon.foregroundStyle(.orange).accessibilityHidden(true); configuration.title }
    }
}

/// Text to copy, with a button.
struct Snippet: View {
    let text: String
    let caption: String
    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(caption).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack(alignment: .top) {
                Text(text).font(.system(.callout, design: .monospaced)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                Button { copyText(text) } label: { Image(systemName: "doc.on.doc") }.buttonStyle(.borderless).help("Copy").accessibilityLabel("Copy: \(caption)")
            }
            .padding(10).background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
    }
}

/// Shows every file the guardrail changes, before anything is written.
struct GuardrailSheet: View {
    @ObservedObject var setup: SetupModel
    let plan: GuardPreview
    let on: Bool
    private var name: String { setup.agents.first { $0.agent == plan.agent }?.name ?? plan.agent }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(on ? "Turn on the guardrail for \(name)?" : "Turn off the guardrail for \(name)?").font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
            Text(plan.changes.isEmpty ? "Nothing needs to change." : "gh-gate makes these changes and nothing else. Your other settings stay as they are.")
                .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(plan.changes) { change in
                        VStack(alignment: .leading, spacing: 5) {
                            Text("\(change.kind.capitalized) \((change.path as NSString).abbreviatingWithTildeInPath)").font(.callout.weight(.medium)).textSelection(.enabled)
                            Text(change.diff).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading).padding(10)
                                .background(Color.primary.opacity(0.06), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                        }
                    }
                    ForEach(plan.notes, id: \.self) { Text($0).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
                }
            }
            .frame(maxHeight: 380)
            if on {
                Text("This is a guardrail, not a security boundary: an agent that runs as you can get around it.").font(.callout).foregroundStyle(.secondary)
            }
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { setup.preview = nil }.keyboardShortcut(.cancelAction)
                Button(on ? "Turn On" : "Turn Off") { setup.applyPreview() }.buttonStyle(.glassProminent).disabled(plan.changes.isEmpty)
                    // Return never takes a protection away.
                    .keyboardShortcut(on ? KeyboardShortcut.defaultAction : nil)
            }
        }
        .padding(24).frame(width: 640)
    }
}
