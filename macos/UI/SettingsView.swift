import ServiceManagement
import SwiftUI

/// macOS keeps the notification permission of an app here once the user has answered.
func openNotificationSettings() {
    NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")!)
}

struct SettingsView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var startup: StartupSettings
    @ObservedObject var setup: SetupModel
    @ObservedObject var updates: UpdateModel
    @State private var confirmingUninstall = false

    private var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                SectionTitle(text: "General")
                Card {
                    VStack(alignment: .leading, spacing: 4) {
                        SettingRow(title: "Appearance", caption: "Follow the system, or always use light or dark.") {
                            Picker("Appearance", selection: $model.appearance) {
                                Text("System").tag(AppearanceChoice.system)
                                Text("Light").tag(AppearanceChoice.light)
                                Text("Dark").tag(AppearanceChoice.dark)
                            }
                            .pickerStyle(.segmented).labelsHidden().fixedSize()
                        }
                        Divider()
                        SettingRow(title: "Launch at login",
                                   caption: "Starts quietly in the menu bar. Open gh-gate from Spotlight or the menu bar to show this window.") {
                            Toggle("Launch at login", isOn: Binding(get: { startup.enabled }, set: { startup.setEnabled($0) }))
                                .labelsHidden().toggleStyle(.switch)
                        }
                        if startup.status == .requiresApproval {
                            HStack {
                                Text("Allow gh-gate in System Settings to finish enabling launch at login.").font(.callout)
                                Spacer()
                                Button("Open Login Items…") { SMAppService.openSystemSettingsLoginItems() }
                            }
                        }
                        if !startup.error.isEmpty {
                            ProblemText(startup.error)
                        }
                        Divider()
                        SettingRow(title: "Show Dock icon while the window is open",
                                   caption: "Closing the window always returns gh-gate to the menu bar only.") {
                            Toggle("Show Dock icon while the window is open", isOn: $model.showDockIcon).labelsHidden().toggleStyle(.switch)
                        }
                        Divider()
                        SettingRow(title: "Keep the approval service running after quitting",
                                   caption: "When off, quitting gh-gate also stops the approval service on this Mac. It starts again when you open gh-gate or the next time you log in, also without the app. Agents can then send requests and your automatic approval rules work.") {
                            Toggle("Keep the approval service running after quitting", isOn: $model.keepServiceOnQuit).labelsHidden().toggleStyle(.switch)
                        }
                    }
                }

                SectionTitle(text: "Notifications")
                Card {
                    VStack(alignment: .leading, spacing: 4) {
                        SettingRow(title: "Banners for new requests",
                                   caption: model.notificationsAllowed == false
                                       ? "macOS is blocking notifications from gh-gate. Requests still appear in the menu bar."
                                       : "Each device has its own notification switch.") {
                            if model.notificationsAllowed == true {
                                // Green words are too pale to read on a light background.
                                Label { Text("Allowed") } icon: { Image(systemName: "checkmark.circle.fill").foregroundStyle(.green) }
                                    .accessibilityLabel("Notifications allowed")
                            } else if model.notificationsAllowed == false {
                                Button("Open Notification Settings…") { openNotificationSettings() }
                            } else {
                                Button("Allow Notifications…") { model.requestNotificationPermission() }
                            }
                        }
                        Divider()
                        SettingRow(title: "Pause notifications",
                                   caption: pauseCaption) {
                            PauseMenu(model: model).menuStyle(.button).fixedSize()
                        }
                    }
                }

                if updates.supported {
                    SectionTitle(text: "Updates")
                    Card {
                        VStack(alignment: .leading, spacing: 4) {
                            SettingRow(title: updates.state.title(version: version), caption: updateCaption) { updateButtons }
                            Divider()
                            SettingRow(title: "Check for updates once a day",
                                       caption: "Asks github.com for the newest version number. Nothing is installed until you click Update.") {
                                Toggle("Check for updates once a day", isOn: $updates.checksDaily).labelsHidden().toggleStyle(.switch)
                            }
                        }
                    }
                }

                if setup.kind == .bundled {
                    SectionTitle(text: "Uninstall")
                    Card {
                        VStack(alignment: .leading, spacing: 6) {
                            SettingRow(title: "Remove gh-gate from this Mac",
                                       caption: "Stops the approval service and removes it, the gh-gate command and the agent guardrails. Do this before you move gh-gate to the Trash. Your requests stay in ~/Library/Application Support/gh-gate and the log in ~/Library/Logs/gh-gate.") {
                                Button("Uninstall\u{2026}", role: .destructive) { confirmingUninstall = true }.disabled(setup.busy != nil || updates.isUpdating || model.isDemo)
                            }
                            if let problem = setup.problems[.service] { ProblemText(problem) }
                        }
                    }
                }

                SectionTitle(text: "About")
                Card {
                    HStack(spacing: 14) {
                        Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 52, height: 52).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("gh-gate \(version)").font(.headline)
                            Text("A human approval gate for GitHub writes requested by AI agents.").foregroundStyle(.secondary)
                            Text("Free software under the GNU Affero General Public License, version 3. Not affiliated with or endorsed by GitHub.").font(.caption).foregroundStyle(.secondary)
                        }
                        Spacer()
                    }
                }
            }
            .padding(20)
        }
        .navigationTitle("Settings")
        .confirmationDialog("Remove gh-gate from this Mac?", isPresented: $confirmingUninstall) {
            Button("Uninstall", role: .destructive) { setup.uninstall() }
            Button("Cancel", role: .cancel) {}
        } message: { Text("This removes the approval service, the gh-gate command and the agent guardrails. Agents on this Mac can no longer send requests, and without a sandbox they can then change GitHub directly. Uninstalling itself changes nothing on GitHub.") }
        .onAppear { setup.refreshIfDue() }
        .navigationSubtitle("")
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in startup.refresh() }
    }

    private var updateCaption: String {
        switch updates.state {
        case .available: return "You have \(version). gh-gate checks that the project signed the update, then restarts. Agents cannot send requests for a few seconds."
        case .downloading: return "gh-gate restarts when the update is installed. You can keep working, or quit and update later."
        case .installing: return "gh-gate restarts when it is done."
        case .installed: return "Restart gh-gate to use it."
        case .failed(let problem), .checkFailed(let problem): return problem
        default: return "You have version \(version)."
        }
    }
    @ViewBuilder private var updateButtons: some View {
        switch updates.state {
        case .checking, .installing: ProgressView().controlSize(.small)
        case .downloading:
            HStack {
                ProgressView().controlSize(.small)
                Button("Cancel") { updates.cancelDownload() }.accessibilityLabel("Cancel the download")
            }
        // Seen only when the automatic restart did not happen.
        case .installed: Button("Restart") { updates.onInstalled?() }.buttonStyle(.glassProminent)
        case .available:
            HStack {
                if let page = updates.page { Button("What\u{2019}s New") { NSWorkspace.shared.open(page) } }
                Button("Update and Restart") { updates.install() }.buttonStyle(.glassProminent).disabled(setup.busy != nil)
            }
        case .idle, .current: Button("Check Now") { updates.check() }
        case .checkFailed: Button("Try Again") { updates.check() }
        case .failed:
            HStack {
                Button("Download\u{2026}") { NSWorkspace.shared.open(updates.downloads) }
                Button("Try Again") { updates.check() }
            }
        }
    }

    private var pauseCaption: String {
        if let until = model.notificationsPausedUntil, until > Date() {
            return "Paused until \(until.formatted(date: .abbreviated, time: .shortened)). Requests still appear in the menu bar."
        }
        return "Mute every banner for a while. Requests still appear in the menu bar."
    }
}
