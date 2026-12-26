import SwiftUI

/// A label on the left, a control on the right, an optional caption underneath.
struct SettingRow<Control: View>: View {
    let title: String
    var caption = ""
    @ViewBuilder var control: Control
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                if !caption.isEmpty {
                    Text(caption).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 12)
            control
        }
        .padding(.vertical, 6)
    }
}

/// Grid rows for host, remote path and optional SSH config of a remote device.
struct ConnectionRows: View {
    @Binding var device: Device
    var body: some View {
        GridRow {
            Text("SSH host").gridColumnAlignment(.trailing)
            TextField("SSH host", text: $device.host, prompt: Text("macbook")).labelsHidden()
        }
        GridRow {
            Text("Remote gh-gate")
            TextField("Remote gh-gate", text: $device.executable, prompt: Text("~/.local/bin/gh-gate")).labelsHidden()
        }
        GridRow {
            Text("SSH config")
            TextField("SSH config", text: $device.sshConfig, prompt: Text("Optional absolute path")).labelsHidden()
        }
    }
}

struct ConnectionFields: View {
    @Binding var device: Device
    var body: some View {
        Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 10) {
            ConnectionRows(device: $device)
        }
        .textFieldStyle(.roundedBorder)
        .autocorrectionDisabled()
    }
}

/// A row of buttons starting with Test Connection; the outcome of the check appears above the row.
struct ConnectionTest<Trailing: View>: View {
    @ObservedObject var model: AppModel
    let device: Device
    @ViewBuilder var trailing: Trailing
    @State private var running = false
    @State private var result: (ok: Bool, message: String)?
    @State private var cancel: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let result {
                // Green words are too pale to read on a light background.
                Label { Text((result.ok ? "Connection test passed. " : "Connection test failed. ") + result.message).textSelection(.enabled) } icon: {
                    Image(systemName: result.ok ? "checkmark.circle.fill" : "xmark.octagon.fill").foregroundStyle(result.ok ? Color.green : Color.red).accessibilityHidden(true)
                }
                    .font(.callout).fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                Button("Test Connection") {
                    result = nil; running = true
                    cancel = model.test(device) { ok, message in
                        running = false; result = (ok, message); cancel = nil
                        announce((ok ? "Connection test passed. " : "Connection test failed. ") + message)
                    }
                }
                .disabled(running || device.host.isEmpty)
                .accessibilityHint(device.host.isEmpty ? "Enter an SSH host first" : "Checks that gh-gate on \(device.host) answers, without saving")
                if running { ProgressView().controlSize(.small).accessibilityLabel("Testing the connection") }
                Spacer()
                trailing
            }
        }
        // A result belongs to the connection it was made with.
        .onChange(of: SSHSettings(device: device)) { _, _ in cancel?(); cancel = nil; running = false; result = nil }
        .onDisappear { cancel?() }
    }
}

/// One device: its name, switch, status, settings and its own pending requests.
struct DeviceView: View {
    @ObservedObject var model: AppModel
    let device: Device
    @State private var draft = Device()
    @ObservedObject var nav: Navigator
    @State private var problem = ""
    @State private var showsAllRows = false
    @FocusState private var nameFocused: Bool
    /// Rows shown before "Show All", so the device's settings stay near the top with thousands of requests.
    static let rowLimit = 50

    private var status: DeviceStatus { model.status(of: device.id) }
    private var connectionChanged: Bool {
        draft.host != device.host || draft.executable != device.executable || draft.sshConfig != device.sshConfig
    }

    var body: some View {
        ScrollViewReader { proxy in
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                header
                statusCard
                let rows = model.pending(for: device.id)
                if !rows.isEmpty {
                    let shown = showsAllRows ? rows[...] : rows.prefix(Self.rowLimit)
                    SectionTitle(text: rows.count > shown.count ? "Pending: oldest \(shown.count) of \(rows.count.formatted())"
                                                                : "Pending: \(rows.count.formatted())")
                    Card(padding: 6) {
                        LazyVStack(spacing: 0) {
                            ForEach(shown) { item in
                                RequestRow(item: item, showsDevice: false, enabled: status.live) { model.open(item) }
                            }
                        }
                    }
                    if rows.count > Self.rowLimit {
                        Button(showsAllRows ? "Show Fewer" : "Show All \(rows.count.formatted())") { showsAllRows.toggle() }
                            .buttonStyle(.link).padding(.leading, 4)
                            .accessibilityLabel(showsAllRows ? "Show only the oldest \(Self.rowLimit) requests from \(device.name)"
                                                             : "Show all \(rows.count.formatted()) requests from \(device.name)")
                    }
                }
                SectionTitle(text: "Device")
                Card {
                    VStack(alignment: .leading, spacing: 4) {
                        SettingRow(title: "Icon") { SymbolPicker(selection: Binding(get: { draft.symbol }, set: { draft.symbol = $0; save() })) }
                            .accessibilityElement(children: .contain)
                        Divider()
                        if device.isLocal && model.env.terminalNotifierInstalled() {
                            SettingRow(title: "Notifications",
                                       caption: "The approval service on this Mac posts its own banners with terminal-notifier, so gh-gate adds none for this device.") {
                                Text("From the service").foregroundStyle(.secondary)
                            }
                        } else {
                            SettingRow(title: "Notifications",
                                       caption: "Show a banner on this Mac for each new request from \(device.name).") {
                                Toggle("Notifications from \(device.name)", isOn: Binding(get: { draft.notifications }, set: { draft.notifications = $0; save() }))
                                    .labelsHidden().toggleStyle(.switch)
                            }
                        }
                    }
                }
                if !device.isLocal {
                    SectionTitle(text: "Connection")
                    Card {
                        VStack(alignment: .leading, spacing: 14) {
                            ConnectionFields(device: $draft)
                            Text("Uses your SSH configuration, keys and jump hosts. Check that `ssh \(draft.host.isEmpty ? "host" : draft.host)` works in Terminal first; no password or host key prompt is answered in the background.")
                                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            ConnectionTest(model: model, device: draft) {
                                if connectionChanged {
                                    // Escape reverts and Return saves while a connection field has unsaved changes.
                                    Button("Revert") { draft.host = device.host; draft.executable = device.executable; draft.sshConfig = device.sshConfig; problem = "" }
                                        .keyboardShortcut(.cancelAction)
                                        .accessibilityLabel("Revert connection changes of \(device.name)")
                                    Button("Save") { save(connection: true) }.buttonStyle(.glassProminent)
                                        .keyboardShortcut(.defaultAction)
                                        .accessibilityLabel("Save connection of \(device.name)")
                                }
                            }
                        }
                    }
                    Button("Remove Device…", role: .destructive) { nav.removing = device.id }
                        .glassButton()
                        .accessibilityLabel("Remove \(device.name)…")
                }
                if !problem.isEmpty {
                    ProblemText("Problem: \(problem)")
                }
                Color.clear.frame(height: 1).id("end").accessibilityHidden(true)
            }
            .padding(20)
        }
        .onAppear { if DemoOptions.scrollToEnd { DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { proxy.scrollTo("end", anchor: .bottom) } } }
        }
        .navigationTitle(device.isLocal ? "This Mac" : "Remote Device")
        .navigationSubtitle("")
        .toolbar {
            ToolbarItem {
                Button { model.openInbox(device.id) } label: { Label("Open Inbox", systemImage: "tray.and.arrow.up") }
                    .disabled(status.phase != .online)
                    .help("Open the approval inbox of \(device.name) in your browser")
                    .accessibilityLabel("Open Inbox of \(device.name)")
            }
        }
        .onAppear {
            var next = device
            if let typed = nav.connectionDrafts[device.id] { next.host = typed.host; next.executable = typed.executable; next.sshConfig = typed.sshConfig }
            draft = next
            if device.isLocal { model.checkLocal() }
        }
        .onDisappear { nav.connectionDrafts[device.id] = connectionChanged ? SSHSettings(device: draft) : nil }
        .onChange(of: problem) { _, text in if !text.isEmpty { announce("Problem: \(text)") } }
        .onChange(of: status.error) { _, text in if !text.isEmpty { announce("Error: \(text)") } }
        // The same error again after Retry is no change, but the person waits for the answer.
        .onReceive(model.retryFailedAgain) { id in if id == device.id { announce("Error: \(model.status(of: id).error)") } }
        .onChange(of: device.id) { _, _ in showsAllRows = false }
        .onChange(of: device) { _, new in
            // Keep unsaved connection edits; take everything else from the saved device.
            var next = new
            if connectionChanged { next.host = draft.host; next.executable = draft.executable; next.sshConfig = draft.sshConfig }
            if nameFocused { next.name = draft.name }
            draft = next
        }
    }

    private var header: some View {
        HStack(spacing: 16) {
            DeviceTile(symbol: draft.symbol, active: device.enabled)
            VStack(alignment: .leading, spacing: 2) {
                TextField("Device name", text: $draft.name)
                    .textFieldStyle(.plain).font(.title.weight(.semibold))
                    .focused($nameFocused)
                    .onSubmit { save() }
                    .onChange(of: nameFocused) { _, focused in if !focused { save() } }
                    .accessibilityLabel("Device name")
                Text(device.isLocal ? "This Mac · requests from agents running here" : "Another Mac · over SSH to \(device.host)")
                    .foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
            Toggle("Use \(device.name)", isOn: Binding(get: { device.enabled }, set: { model.setEnabled(device.id, $0) }))
                .labelsHidden().toggleStyle(.switch).controlSize(.large)
                .help(device.isLocal ? "Runs the approval service on this Mac" : "Connects to this device")
                .accessibilityValue(deviceSwitchValue(device, model.status(of: device.id)))
        }
    }

    private var statusCard: some View {
        Card {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    StatusPill(phase: status.phase, local: device.isLocal)
                    if status.busy { ProgressView().controlSize(.small).accessibilityLabel("Working") }
                    Text(status.message).foregroundStyle(.secondary).lineLimit(3)
                    Spacer()
                    switch status.phase {
                    case .reconnecting, .stopped:
                        // A service that is not stopped but does not answer must stop before a start helps.
                        let start = status.phase == .stopped ? "Start" : "Restart"
                        Button(device.isLocal ? start : "Retry Now") { model.retry(device.id) }.glassButton().disabled(status.busy)
                            .accessibilityLabel(device.isLocal ? "\(start) the approval service" : "Retry connecting to \(device.name) now")
                    case .online:
                        Button("Open Inbox") { model.openInbox(device.id) }.glassButton()
                            .accessibilityLabel("Open Inbox of \(device.name)")
                    default: EmptyView()
                    }
                }
                if !status.error.isEmpty {
                    ProblemText("Error: \(status.error)")
                }
                if device.isLocal {
                    Divider()
                    if status.phase == .notInstalled {
                        Text("The approval service is not set up on this Mac. Start it in Setup, in the sidebar. You can use this Mac to review requests from other Macs without it.")
                            .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                    } else {
                        HStack {
                            Text(device.enabled
                                 ? "Agents on this Mac can send requests while the approval service runs."
                                 : status.serviceRunning == true
                                   ? "Off here, but an approval service process is still running on this Mac."
                                   : "Off. Agents on this Mac cannot send requests until you switch this on.")
                                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            Spacer()
                            if !model.isDemo {
                                Button("Show Service Log") { NSWorkspace.shared.open(model.daemonLogURL) }.buttonStyle(.link)
                                    .accessibilityHint("Opens the approval service log of this Mac")
                            }
                        }
                    }
                }
            }
        }
    }

    /// Saves the name, icon and notification choice. Connection fields are saved only by their own
    /// Save button, so a half-typed host is never connected to because another control changed.
    private func save(connection: Bool = false) {
        var next = draft
        if !connection { next.host = device.host; next.executable = device.executable; next.sshConfig = device.sshConfig }
        next.name = next.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard next != device else { problem = ""; return }
        if let message = model.update(next) {
            problem = message
            if next.name != device.name && !nameFocused { draft.name = device.name }
        } else { problem = ""; draft.name = next.name }
    }
}

/// Sheet for adding another Mac over SSH.
struct AddDeviceSheet: View {
    @ObservedObject var model: AppModel
    @ObservedObject var nav: Navigator
    @State private var draft = Device(name: "", symbol: "laptopcomputer")
    @State private var problem = ""
    @FocusState private var nameFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 14) {
                DeviceTile(symbol: draft.symbol, size: 48)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Add a Device").font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
                    Text("Review requests from another Mac that runs gh-gate.").foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 10) {
                GridRow {
                    Text("Name").gridColumnAlignment(.trailing)
                    TextField("Name", text: $draft.name, prompt: Text("MacBook Pro")).labelsHidden()
                        .focused($nameFocused)
                }
                GridRow {
                    Text("Icon")
                    SymbolPicker(selection: $draft.symbol)
                }
                Divider().gridCellUnsizedAxes(.horizontal).padding(.vertical, 4)
                ConnectionRows(device: $draft)
            }
            .textFieldStyle(.roundedBorder)
            .autocorrectionDisabled()
            Text("The name appears on every request and notification from this device. The host is an alias from your SSH configuration; check that `ssh \(draft.host.isEmpty ? "host" : draft.host)` works in Terminal first.")
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if !problem.isEmpty {
                ProblemText("Problem: \(problem)")
            }
            ConnectionTest(model: model, device: draft) {
                Button("Cancel", role: .cancel) { nav.addingDevice = false }.keyboardShortcut(.cancelAction)
                Button("Add Device") {
                    var device = draft
                    device.name = device.name.trimmingCharacters(in: .whitespacesAndNewlines)
                    if let message = model.add(device) { problem = message } else {
                        nav.addingDevice = false; nav.selection = .device(device.id)
                    }
                }
                .buttonStyle(.glassProminent).keyboardShortcut(.defaultAction)
            }
        }
        .padding(24)
        .frame(width: 540)
        // The sheet opens with the keyboard in the name field; Escape cancels and Return adds.
        .defaultFocus($nameFocused, true)
        .onAppear { DispatchQueue.main.async { nameFocused = true } }
        .onChange(of: problem) { _, text in if !text.isEmpty { announce("Problem: \(text)") } }
    }
}

/// What VoiceOver says for a device's on/off switch: its state and the device's status.
func deviceSwitchValue(_ device: Device, _ status: DeviceStatus) -> String {
    device.enabled ? "On, \(status.phase.label(local: device.isLocal))" : "Off"
}
