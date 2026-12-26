import SwiftUI

/// The main window: sidebar of requests and devices, detail on the right.
struct MainView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var nav: Navigator
    @ObservedObject var startup: StartupSettings
    @ObservedObject var setup: SetupModel
    @ObservedObject var updates: UpdateModel

    var body: some View {
        NavigationSplitView {
            SidebarView(model: model, nav: nav, setup: setup, updates: updates)
                .navigationSplitViewColumnWidth(min: 210, ideal: 240, max: 320)
        } detail: {
            // The window is translucent, so nothing blurs content that scrolls under the toolbar.
            // An empty first row keeps each page's scroll view, and its clipping, below the toolbar.
            VStack(spacing: 0) {
                Color.clear.frame(height: 1)
                detail
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .scrollContentBackground(.hidden)
            }
        }
        .sheet(isPresented: $nav.addingDevice) { AddDeviceSheet(model: model, nav: nav) }
        .confirmationDialog(removing.map { "Remove \($0.name)?" } ?? "Remove device?",
                            isPresented: Binding(get: { removing != nil }, set: { if !$0 { nav.removing = nil } }),
                            presenting: removing) { device in
            Button("Remove \(device.name)", role: .destructive) { model.remove(device.id); nav.removing = nil }
            Button("Cancel", role: .cancel) { nav.removing = nil }
        } message: { device in
            Text("gh-gate stops showing its requests on this Mac. Nothing changes on \(device.name).")
        }
        .alert("gh-gate is removed from this Mac", isPresented: $setup.removed) {
            Button("Quit") { RunLoop.main.perform(inModes: [.common]) { NSApp.terminate(nil) } }
            Button("Show in Finder") { NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL]) }
        } message: { Text("Quit, then move the app to the Trash.") }
        .onChange(of: model.devices.map(\.id)) { _, ids in
            if case .device(let id) = nav.selection, !ids.contains(id) { nav.selection = .requests }
        }
    }

    /// Only remote devices can be removed.
    private var removing: Device? {
        nav.removing.flatMap { id in model.devices.first { $0.id == id && !$0.isLocal } }
    }

    @ViewBuilder private var detail: some View {
        switch nav.selection {
        case .requests:
            RequestsView(model: model, nav: nav)
        case .device(let id):
            if let device = model.devices.first(where: { $0.id == id }) {
                DeviceView(model: model, device: device, nav: nav).id(id)
            } else {
                RequestsView(model: model, nav: nav)
            }
        case .settings:
            SettingsView(model: model, startup: startup, setup: setup, updates: updates)
        case .setup:
            SetupView(model: model, setup: setup, startup: startup)
        }
    }
}

struct SidebarView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var nav: Navigator
    @ObservedObject var setup: SetupModel
    @ObservedObject var updates: UpdateModel

    var body: some View {
        List(selection: Binding<SidebarItem?>(get: { nav.selection }, set: { if let item = $0 { nav.selection = item } })) {
            HStack {
                Label("Requests", systemImage: "tray.full")
                Spacer()
                if !model.pending.isEmpty { CountBadge(count: model.pending.count, prominent: true) }
            }
            .tag(SidebarItem.requests)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Requests")
            .accessibilityValue(pendingSummary(count: model.pending.count, devices: model.devicesWithPending, watching: model.watching))

            Section("Devices") {
                ForEach(model.devices.filter(\.isLocal)) { row($0) }
                ForEach(model.devices.filter { !$0.isLocal }) { row($0) }
                    .onMove { model.moveRemotes(fromOffsets: $0, toOffset: $1) }
            }

            Section {
                HStack {
                    Label("Setup", systemImage: "checklist")
                    Spacer()
                    if setup.unfinished { Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.orange).imageScale(.small) }
                }
                .tag(SidebarItem.setup)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Setup")
                .accessibilityValue(setup.unfinished ? "Not finished" : "")
                HStack {
                    Label("Settings", systemImage: "gearshape")
                    Spacer()
                    if updates.available != nil { Image(systemName: "arrow.down.circle.fill").foregroundStyle(.tint).imageScale(.small) }
                }
                .tag(SidebarItem.settings)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Settings")
                .accessibilityValue(updates.available != nil ? "Update available" : "")
            }
        }
        .safeAreaInset(edge: .bottom) {
            Button { nav.addingDevice = true } label: {
                Label("Add Device", systemImage: "plus").frame(maxWidth: .infinity)
            }
            .glassButton()
            .controlSize(.large)
            .padding(12)
            .help("Add another Mac over SSH")
            .accessibilityHint("Adds another Mac over SSH")
        }
    }

    private func row(_ device: Device) -> some View {
        let status = model.status(of: device.id)
        let count = model.pending(for: device.id).count
        let phase = device.enabled ? status.phase.label(local: device.isLocal) : "Off"
        return HStack(spacing: 8) {
            Label {
                VStack(alignment: .leading, spacing: 1) {
                    Text(device.name).lineLimit(1)
                    Text(device.origin).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            } icon: {
                Image(systemName: device.symbol)
            }
            Spacer(minLength: 4)
            // The status mark stays next to the count, so a device with stale rows still shows it is not online.
            if count > 0 && status.phase != .online { StatusDot(phase: status.phase) }
            if count > 0 { CountBadge(count: count) } else { StatusDot(phase: status.phase) }
        }
        .opacity(device.enabled ? 1 : 0.6)
        .help("\(device.name): \(phase)")
        .tag(SidebarItem.device(device.id))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(device.name), \(device.origin)")
        .accessibilityValue(count > 0 ? "\(phase), \(count.formatted()) pending" : phase)
        .accessibilityAction(named: device.enabled ? "Switch Off \(device.name)" : "Switch On \(device.name)") { model.setEnabled(device.id, !device.enabled) }
        .accessibilityAction(named: "Open Inbox of \(device.name)") { if status.phase == .online { model.openInbox(device.id) } }
        .contextMenu {
            Button(device.enabled ? "Switch Off \(device.name)" : "Switch On \(device.name)") { model.setEnabled(device.id, !device.enabled) }
            Button("Open Inbox") { model.openInbox(device.id) }.disabled(status.phase != .online)
            if !device.isLocal {
                Divider()
                Button("Remove Device\u{2026}", role: .destructive) { nav.removing = device.id }
            }
        }
    }
}

/// Every pending request, from every enabled device, oldest first. The list is lazy: with
/// thousands of requests only the rows on screen exist, and the count is always shown above it.
struct RequestsView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var nav: Navigator
    @State private var search = ""
    @FocusState private var searchFocused: Bool

    var body: some View {
        let shown = filterPending(model.pending, query: search)
        let total = model.pending.count
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                ForEach(model.troubled) { device in
                    let status = model.status(of: device.id)
                    Card(padding: 12) {
                        HStack(spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 1) {
                                Text("\(device.name) needs attention").font(.callout.weight(.medium))
                                Text(status.error.isEmpty ? status.message : status.error)
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(2)
                            }
                            .accessibilityElement(children: .combine)
                            Spacer()
                            Button("Show") { nav.selection = .device(device.id) }.glassButton()
                                .accessibilityLabel("Show \(device.name)")
                        }
                    }
                }
                if total == 0 {
                    EmptyRequests(hasDevices: model.devices.contains(where: \.enabled), watching: model.watching,
                                  // A service that is only switched off has its switch on its own page.
                                  setUp: { nav.selection = model.localInstalled ? .device(model.local.id) : .setup },
                                  addDevice: { nav.addingDevice = true })
                } else {
                    Text(search.isEmpty ? "Oldest first"
                                        : "\(shown.count.formatted()) of \(total.formatted()) match \u{201C}\(search)\u{201D}")
                        .font(.callout).foregroundStyle(.secondary).padding(.leading, 4)
                        .accessibilityAddTraits(.isHeader)
                    if shown.isEmpty {
                        Text("No pending approval matches \u{201C}\(search)\u{201D}.")
                            .foregroundStyle(.secondary).frame(maxWidth: .infinity).padding(.vertical, 50)
                    } else {
                        Card(padding: 6) {
                            LazyVStack(spacing: 0) {
                                ForEach(shown) { item in
                                    RequestRow(item: item, enabled: model.status(of: item.device.id).live) { model.open(item) }
                                }
                            }
                        }
                    }
                }
            }
            .padding(20)
        }
        .navigationTitle("Requests")
        .navigationSubtitle(pendingSummary(count: total, devices: model.devicesWithPending, watching: model.watching))
        .toolbar { ToolbarItem { PauseMenu(model: model) } }
        .searchable(text: $search, placement: .toolbar, prompt: "Filter requests")
        .searchFocused($searchFocused)
        .onAppear { if nav.findRequested { nav.findRequested = false; searchFocused = true } }
        .onChange(of: nav.findRequested) { _, wanted in if wanted { nav.findRequested = false; searchFocused = true } }
    }
}

struct EmptyRequests: View {
    let hasDevices: Bool
    let watching: Bool
    let setUp: () -> Void
    let addDevice: () -> Void
    var body: some View {
        VStack(spacing: 10) {
            Image(nsImage: statusIcon(description: "")).renderingMode(.template).resizable()
                .frame(width: 54, height: 54).foregroundStyle(.tertiary)
                .accessibilityHidden(true)
            Text(watching || !hasDevices ? "No pending approvals" : "Not connected").font(.title3.weight(.semibold))
            Text(hasDevices && !watching ? "Requests appear here once a device is connected." : hasDevices ? "When an agent asks to change something on GitHub, the request appears here."
                            : "Set up this Mac or add another Mac to see its requests here.")
                .foregroundStyle(.secondary).multilineTextAlignment(.center).frame(maxWidth: 340)
            if !hasDevices {
                HStack(spacing: 10) {
                    Button("Set Up This Mac", action: setUp).buttonStyle(.glassProminent)
                    Button("Add Device…", action: addDevice).glassButton()
                }
                .controlSize(.large).padding(.top, 6)
            }
        }
        .frame(maxWidth: .infinity).padding(.vertical, 70)
    }
}

/// Toolbar bell: mute every banner for a while.
struct PauseMenu: View {
    @ObservedObject var model: AppModel
    private var paused: Bool { (model.notificationsPausedUntil ?? .distantPast) > Date() }
    var body: some View {
        Menu {
            if paused, let until = model.notificationsPausedUntil {
                Text("Paused until \(until.formatted(date: .omitted, time: .shortened))")
                Button("Resume Notifications") { model.pauseNotifications(for: nil) }
                Divider()
            }
            Button("Pause for 1 Hour") { model.pauseNotifications(for: 3600) }
            Button("Pause for 4 Hours") { model.pauseNotifications(for: 4 * 3600) }
            Button("Pause Until Tomorrow") { model.pauseNotifications(for: secondsUntilTomorrowMorning()) }
        } label: {
            Label(paused ? "Notifications paused" : "Pause notifications", systemImage: paused ? "bell.slash" : "bell")
        }
        .help(paused ? "Notifications are paused" : "Pause notifications")
        .accessibilityLabel("Notifications")
        .accessibilityValue(paused ? "Paused until \((model.notificationsPausedUntil ?? Date()).formatted(date: .omitted, time: .shortened))" : "On")
    }
}
