import SwiftUI

/// What the menu bar item opens: pending requests grouped by device.
struct PopoverView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var updates: UpdateModel
    /// Show the main window, optionally on a given sidebar item.
    let showWindow: (SidebarItem?) -> Void
    let quit: () -> Void
    let dismiss: () -> Void
    /// Rows shown per device; the rest are one click away in the window.
    static let rowsPerDevice = 8

    private enum Focus: Hashable { case row(String), open }
    @FocusState private var focus: Focus?

    private var groups: [(device: Device, items: [PendingItem])] {
        model.devices.compactMap { device in
            let items = model.pending(for: device.id)
            return items.isEmpty ? nil : (device, items)
        }
    }

    var body: some View {
        let groups = self.groups, troubled = model.troubled
        VStack(spacing: 0) {
            header
            Divider().opacity(0.5)
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if !troubled.isEmpty {
                        VStack(spacing: 6) {
                            ForEach(troubled) { device in
                                HStack(spacing: 8) {
                                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).accessibilityHidden(true)
                                    Text("\(device.name): \(model.status(of: device.id).phase.label(local: device.isLocal))")
                                        .font(.callout.weight(.medium)).lineLimit(2)
                                    Spacer(minLength: 8)
                                    Button("Show") { showWindow(.device(device.id)); dismiss() }.glassButton().controlSize(.small)
                                        .accessibilityLabel("Show \(device.name)")
                                }
                                .padding(.horizontal, 8)
                            }
                        }
                    }
                    if groups.isEmpty && troubled.isEmpty {
                        VStack(spacing: 6) {
                            Image(systemName: model.watching ? "checkmark.seal" : "moon.zzz").font(.system(size: 28)).foregroundStyle(.tertiary).accessibilityHidden(true)
                            Text(model.watching ? "No pending approvals" : model.devices.contains { $0.enabled } ? "Connecting\u{2026}" : "No device is switched on").font(.callout.weight(.medium))
                        }
                        .frame(maxWidth: .infinity).padding(.vertical, 22)
                    }
                    ForEach(groups, id: \.device.id) { group in
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Image(systemName: group.device.symbol).imageScale(.small)
                                Text(group.device.name)
                                Spacer()
                                Text(group.items.count.formatted()).monospacedDigit()
                            }
                            .font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                            .padding(.horizontal, 8).padding(.bottom, 2)
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel("\(group.device.name), \(group.items.count.formatted()) pending")
                            .accessibilityAddTraits(.isHeader)
                            ForEach(group.items.prefix(Self.rowsPerDevice)) { item in
                                RequestRow(item: item, showsDevice: false, compact: true, enabled: model.status(of: group.device.id).live) {
                                    model.open(item); dismiss()
                                }
                                .focused($focus, equals: .row(item.id))
                            }
                            if group.items.count > Self.rowsPerDevice {
                                let more = group.items.count - Self.rowsPerDevice
                                Button("\(more.formatted()) more…") { showWindow(.device(group.device.id)); dismiss() }
                                    .buttonStyle(.link).font(.caption).padding(.horizontal, 8).padding(.top, 2)
                                    .accessibilityLabel("Show \(more.formatted()) more requests from \(group.device.name) in the window")
                            }
                        }
                    }
                }
                .padding(10)
            }
            .frame(maxHeight: 460)
            .fixedSize(horizontal: false, vertical: true)
            Divider().opacity(0.5)
            if let version = updates.available {
                Button { showWindow(.settings); dismiss() } label: {
                    Label("gh-gate \(version.description) is available", systemImage: "arrow.down.circle.fill").font(.callout)
                }
                .buttonStyle(.link).padding(.top, 10)
                .accessibilityHint("Shows the update in Settings")
            }
            footer
        }
        .frame(width: 360)
        // Each time it opens, the keyboard starts on the oldest request, or on Open gh-gate.
        .onAppear {
            let first = groups.first?.items.first.map { Focus.row($0.id) } ?? .open
            DispatchQueue.main.async { focus = first }
        }
        .onExitCommand(perform: dismiss)
    }

    private var header: some View {
        HStack(spacing: 10) {
            Image(nsImage: statusIcon(description: "")).renderingMode(.template).resizable().frame(width: 22, height: 22)
                .foregroundStyle(Brand.green).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 0) {
                Text("gh-gate").font(.headline)
                Text(pendingSummary(count: model.pending.count, devices: model.devicesWithPending, watching: model.watching))
                    .font(.caption).foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            Spacer()
            PauseMenu(model: model).menuStyle(.borderlessButton).labelStyle(.iconOnly).fixedSize()
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
    }

    private var footer: some View {
        HStack(spacing: 8) {
            Button { showWindow(nil); dismiss() } label: { Label("Open gh-gate", systemImage: "macwindow") }
                .glassButton().keyboardShortcut("o")
                .focused($focus, equals: .open)
            Spacer()
            Button { showWindow(.settings); dismiss() } label: { Label("Settings", systemImage: "gearshape") }
                .glassButton().labelStyle(.iconOnly).keyboardShortcut(",").help("Settings")
            Button { dismiss(); quit() } label: { Label("Quit gh-gate", systemImage: "power") }
                .glassButton().labelStyle(.iconOnly).keyboardShortcut("q").help("Quit gh-gate")
        }
        .padding(10)
    }
}
