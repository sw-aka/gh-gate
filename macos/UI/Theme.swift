import Combine
import SwiftUI

enum Brand {
    /// The seal green of the app icon, used for primary actions and counts.
    static let green = Color(red: 0.15, green: 0.64, blue: 0.35)
    /// Darker, so white numbers on it are easy to read.
    static let badge = Color(red: 0.09, green: 0.50, blue: 0.27)
}

/// Where the main window is looking. Shared by the window, the menu bar popover and the app menus.
enum SidebarItem: Hashable {
    case requests
    case device(UUID)
    case setup
    case settings
}

/// Switches for scripted demo runs (`--demo`), set once from the command line.
enum DemoOptions {
    /// Device pages open scrolled to their end.
    static var scrollToEnd = false
    /// The setup page opens on its sandbox instructions.
    static var sandboxed = false
}

final class Navigator: ObservableObject {
    @Published var selection: SidebarItem = .requests
    @Published var addingDevice = false
    /// The device whose removal waits for confirmation, from its page or the Device menu.
    @Published var removing: UUID?
    /// Connection changes that were typed but not saved, so looking at another page does not lose them.
    var connectionDrafts: [UUID: SSHSettings] = [:]
    /// Set by Edit > Find to move the keyboard focus to the request filter.
    @Published var findRequested = false
}

extension DevicePhase {
    var color: Color {
        switch self {
        case .online: return .green
        case .connecting, .reconnecting: return .orange
        case .stopped, .notInstalled: return .red
        case .off: return .secondary
        }
    }
    /// A shape for the status, so it does not rest on colour alone: filled when working, a ring
    /// while connecting, a warning mark when stopped or missing, hollow when off.
    var symbol: String {
        switch self {
        case .online: return "circle.fill"
        case .connecting, .reconnecting: return "circle.dotted"
        case .stopped, .notInstalled: return "exclamationmark.circle.fill"
        case .off: return "circle"
        }
    }
    func label(local: Bool) -> String {
        switch self {
        case .online: return local ? "Running" : "Connected"
        case .connecting: return local ? "Starting" : "Connecting"
        case .reconnecting: return "Reconnecting"
        case .stopped: return "Stopped"
        case .notInstalled: return "Not installed"
        case .off: return "Off"
        }
    }
}

extension Device {
    var isLocal: Bool { kind == .local }
    /// "This Mac" for the local device, the SSH host for a remote one.
    var origin: String { isLocal ? "This Mac" : host }
}

/// An SF Symbol for the kind of GitHub write a request asks for.
func operationSymbol(_ operation: String) -> String {
    let text = operation.lowercased()
    // What follows names a branch or a fork, which can hold any word.
    if text.hasPrefix("create pull request") || text.hasPrefix("create draft pull request") { return "arrow.triangle.pull" }
    if text.contains("merge") { return "arrow.triangle.merge" }
    if text.contains("pull request") || text.contains("review") { return "arrow.triangle.pull" }
    if text.contains("issue") { return "smallcircle.filled.circle" }
    if text.contains("release") || text.contains("tag") { return "tag" }
    if text.contains("push") || text.contains("branch") || text.contains("stack") { return "arrow.triangle.branch" }
    if text.contains("comment") || text.contains("discussion") { return "text.bubble" }
    if text.contains("label") || text.contains("milestone") { return "signpost.right" }
    if text.contains("secret") || text.contains("key") { return "key" }
    if text.contains("repo") || text.contains("fetch") || text.contains("read") { return "book.closed" }
    return "square.and.pencil"
}

/// "now", "5 min", "2 hr", "3 d": how long a request has been waiting.
func waiting(since date: Date, now: Date = Date()) -> String {
    let seconds = max(0, now.timeIntervalSince(date))
    if seconds < 60 { return "now" }
    if seconds < 3600 { return "\(Int(seconds / 60)) min" }
    if seconds < 86400 { return "\(Int(seconds / 3600)) hr" }
    return "\(Int(seconds / 86400)) d"
}

/// The same as `waiting`, in words VoiceOver reads well: "waiting 5 minutes".
func waitingSpoken(since date: Date, now: Date = Date()) -> String {
    let seconds = max(0, now.timeIntervalSince(date))
    func unit(_ n: Int, _ word: String) -> String { "waiting \(n) \(word)\(n == 1 ? "" : "s")" }
    if seconds < 60 { return "waiting less than a minute" }
    if seconds < 3600 { return unit(Int(seconds / 60), "minute") }
    if seconds < 86400 { return unit(Int(seconds / 3600), "hour") }
    return unit(Int(seconds / 86400), "day")
}

func pendingSummary(count: Int, devices: Int, watching: Bool) -> String {
    if count == 0 { return watching ? "No pending approvals" : "Not connected" }
    let requests = "\(count.formatted()) pending approval\(count == 1 ? "" : "s")"
    return devices > 1 ? "\(requests) across \(devices) devices" : requests
}

/// Seconds until 8:00 tomorrow, for "Pause Until Tomorrow".
func secondsUntilTomorrowMorning() -> TimeInterval {
    let calendar = Calendar.current
    let morning = calendar.nextDate(after: Date(), matching: DateComponents(hour: 8), matchingPolicy: .nextTime) ?? Date().addingTimeInterval(12 * 3600)
    return max(60, morning.timeIntervalSinceNow)
}

/// A problem in words: red text is hard to read on white, so only the icon is red.
struct ProblemText: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        Label { Text(text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) } icon: {
            Image(systemName: "exclamationmark.circle.fill").foregroundStyle(.red).accessibilityHidden(true)
        }.font(.callout)
    }
}
