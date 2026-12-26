import SwiftUI

/// A device's status as a small mark whose shape and colour both change with the phase.
/// Hidden from VoiceOver: every place that shows it also says the status in words.
struct StatusDot: View {
    let phase: DevicePhase
    @ScaledMetric(relativeTo: .caption) private var size: CGFloat = 9
    @Environment(\.colorSchemeContrast) private var contrast
    var body: some View {
        Image(systemName: phase.symbol)
            .resizable().scaledToFit()
            .fontWeight(.semibold)
            .foregroundStyle(phase.color)
            .frame(width: size, height: size)
            .opacity(phase == .off && contrast != .increased ? 0.6 : 1)
            .accessibilityHidden(true)
    }
}

/// Status as a small capsule: dot and word.
struct StatusPill: View {
    let phase: DevicePhase
    let local: Bool
    @Environment(\.colorSchemeContrast) private var contrast
    var body: some View {
        HStack(spacing: 6) {
            StatusDot(phase: phase)
            Text(phase.label(local: local)).font(.callout.weight(.medium))
        }
        .padding(.horizontal, 10).padding(.vertical, 4)
        .background(phase.color.opacity(phase == .off ? 0.10 : 0.14), in: Capsule())
        .overlay(Capsule().strokeBorder(phase.color.opacity(contrast == .increased ? 0.8 : 0)))
        .accessibilityElement(children: .combine)
    }
}

struct CountBadge: View {
    let count: Int
    var prominent = false
    var body: some View {
        Text(count.formatted())
            .font(.caption.weight(.semibold)).monospacedDigit()
            .padding(.horizontal, 6).frame(minWidth: 20, minHeight: 18)
            .foregroundStyle(prominent ? Color.white : Color.secondary)
            .background(prominent ? AnyShapeStyle(Brand.badge) : AnyShapeStyle(Color.primary.opacity(0.08)), in: Capsule())
            .accessibilityLabel("\(count.formatted()) pending")
    }
}

/// The device a request came from: icon and the name the user gave it.
struct DeviceChip: View {
    let device: Device
    @Environment(\.colorSchemeContrast) private var contrast
    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: device.symbol).imageScale(.small)
            Text(device.name).lineLimit(1)
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(.secondary)
        .padding(.horizontal, 8).padding(.vertical, 3)
        .background(Color.primary.opacity(contrast == .increased ? 0.14 : 0.06), in: Capsule())
        .accessibilityLabel("From \(device.name)")
    }
}

/// A device symbol on a tinted glass tile.
struct DeviceTile: View {
    let symbol: String
    var size: CGFloat = 56
    var active = true
    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size * 0.42, weight: .medium))
            .foregroundStyle(active ? AnyShapeStyle(Brand.green) : AnyShapeStyle(.secondary))
            .frame(width: size, height: size)
            .glassEffect(.regular, in: RoundedRectangle(cornerRadius: size * 0.28, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// How long a request has waited, from the shared clock.
struct WaitingText: View {
    let since: Date
    @ObservedObject private var clock = WaitClock.shared
    var body: some View {
        Text(waiting(since: since, now: max(clock.now, Date(timeIntervalSinceNow: -1))))
            .font(.caption).monospacedDigit()
            .foregroundStyle(.secondary)
    }
}

/// One pending request. Clicking it opens the review page in the browser. VoiceOver reads it as
/// one element: what it is, where, from which device and for how long, with the review as its action.
struct RequestRow: View {
    let item: PendingItem
    var showsDevice = true
    var compact = false
    var enabled = true
    let open: () -> Void
    @State private var hovering = false
    @ObservedObject private var clock = WaitClock.shared
    @Environment(\.colorSchemeContrast) private var contrast
    @ScaledMetric(relativeTo: .body) private var tile: CGFloat = 34
    @ScaledMetric(relativeTo: .callout) private var compactTile: CGFloat = 28

    private var heading: String { item.request.title.isEmpty ? item.request.operation : item.request.title }
    private var spoken: String {
        let what = item.request.title.isEmpty ? "\(item.request.operation) in \(item.request.repo)"
                                              : "\(item.request.title). \(item.request.operation) in \(item.request.repo)"
        return "\(what), from \(item.device.name), \(waitingSpoken(since: item.since, now: max(clock.now, Date(timeIntervalSinceNow: -1))))"
    }

    /// On its own, so the compiler does not have to solve the whole row at once.
    private var details: some View {
        HStack(spacing: 4) {
            if !item.request.title.isEmpty { Text(item.request.operation); Text("·") }
            Text(item.request.repo)
        }
    }

    var body: some View {
        let side = compact ? compactTile : tile
        Button(action: open) {
            HStack(spacing: compact ? 10 : 12) {
                Image(systemName: operationSymbol(item.request.operation))
                    .font(compact ? .callout.weight(.medium) : .body.weight(.medium))
                    .foregroundStyle(Brand.green)
                    .frame(width: side, height: side)
                    .background(Brand.green.opacity(contrast == .increased ? 0.25 : 0.13), in: RoundedRectangle(cornerRadius: compact ? 8 : 10, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text(heading)
                        .font(compact ? .callout.weight(.medium) : .body.weight(.medium))
                        .lineLimit(1).truncationMode(.tail)
                    details
                        .font(compact ? .caption : .callout).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 8)
                if showsDevice && !compact { DeviceChip(device: item.device) }
                WaitingText(since: item.since).frame(minWidth: 38, alignment: .trailing)
                Image(systemName: enabled ? "arrow.up.forward" : "clock.arrow.circlepath")
                    .font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                    // A row that cannot be opened says so by its mark, not only by being dimmed.
                    .opacity(!enabled || hovering ? 1 : 0)
            }
            .padding(.horizontal, compact ? 8 : 12).padding(.vertical, compact ? 6 : 9)
            .contentShape(Rectangle())
            .background(Color.primary.opacity(hovering && enabled ? 0.07 : 0), in: RoundedRectangle(cornerRadius: compact ? 9 : 12, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : (contrast == .increased ? 0.7 : 0.5))
        .onHover { hovering = $0 }
        .help(enabled ? "Review in your browser" : "Waiting for \(item.device.name) to reconnect")
        .contextMenu {
            Button("Review in Browser", action: open).disabled(!enabled)
            Divider()
            Button("Copy Request ID") { copyText(item.request.id) }
            Button("Copy Repository") { copyText(item.request.repo) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(spoken)
        .accessibilityValue(enabled ? "" : "Unavailable until \(item.device.name) reconnects")
        .accessibilityHint(enabled ? "Opens the review page in your browser" : "")
        .accessibilityAction { if enabled { open() } }
        .accessibilityAction(named: "Copy Request ID") { copyText(item.request.id) }
        .accessibilityAction(named: "Copy Repository") { copyText(item.request.repo) }
    }
}

/// Makes VoiceOver say the outcome of an action, which otherwise only appears somewhere on the page.
func announce(_ text: String) { AccessibilityNotification.Announcement(text).post() }

/// Puts text on the clipboard.
func copyText(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
}

/// A translucent rounded panel that groups related content in the detail pane. Opaque with
/// Reduce Transparency, and with a clear border with Increase Contrast.
struct Card<Content: View>: View {
    var padding: CGFloat = 16
    @ViewBuilder var content: Content
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.accessibilityReduceTransparency) private var opaque
    var body: some View {
        content
            .padding(padding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.background.opacity(opaque ? 1 : 0.55), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Color.primary.opacity(contrast == .increased ? 0.45 : 0.07)))
    }
}

/// Shown when quitting takes more than a moment.
struct QuittingView: View {
    static let text = "Waiting for the approval service to stop. It finishes an approved change first, which can take up to a minute."
    var body: some View {
        HStack(spacing: 14) {
            ProgressView().controlSize(.small)
            VStack(alignment: .leading, spacing: 3) {
                Text("Quitting gh-gate\u{2026}").font(.headline)
                Text(Self.text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(20).frame(width: 380)
    }
}

struct SectionTitle: View {
    let text: String
    var body: some View {
        Text(text).font(.headline).foregroundStyle(.secondary).padding(.leading, 4).accessibilityAddTraits(.isHeader)
    }
}

/// Picks one of the device symbols. VoiceOver reads it as a group of choices, the chosen one selected.
struct SymbolPicker: View {
    @Binding var selection: String
    @ScaledMetric(relativeTo: .body) private var width: CGFloat = 36
    @ScaledMetric(relativeTo: .body) private var height: CGFloat = 30
    var body: some View {
        HStack(spacing: 8) {
            ForEach(Device.symbols, id: \.self) { symbol in
                Button { selection = symbol } label: {
                    Image(systemName: symbol)
                        .font(.body.weight(.medium))
                        .frame(width: width, height: height)
                        .foregroundStyle(selection == symbol ? Color.white : Color.primary)
                        .background(selection == symbol ? AnyShapeStyle(Brand.green.gradient) : AnyShapeStyle(Color.primary.opacity(0.07)),
                                    in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(symbolName(symbol))
                .accessibilityAddTraits(selection == symbol ? .isSelected : [])
                .help(symbolName(symbol))
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Device icon")
    }
    private func symbolName(_ symbol: String) -> String {
        switch symbol {
        case "laptopcomputer": return "MacBook"
        case "desktopcomputer": return "iMac"
        case "macmini": return "Mac mini"
        case "macstudio": return "Mac Studio"
        case "macpro.gen3": return "Mac Pro"
        default: return "Server"
        }
    }
}

extension View {
    /// A clear Liquid Glass button. The brand tint is kept for prominent actions and switches.
    func glassButton() -> some View { buttonStyle(.glass).tint(nil) }
}
