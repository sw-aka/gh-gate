import Foundation

// Shared data types of the unified gh-gate app. The UI reads these; AppModel owns them.

enum DeviceKind: String, Codable { case local, ssh }

/// One Mac whose approval requests this app shows: this Mac (`local`) or another Mac over SSH.
struct Device: Codable, Identifiable, Equatable {
    var id = UUID()
    var kind: DeviceKind = .ssh
    /// The name the user gave the device. Shown on every request, notification and menu row.
    var name = ""
    /// SF Symbol name for the device, one of `Device.symbols`.
    var symbol = "laptopcomputer"
    var enabled = true
    /// Banners for new requests from this device.
    var notifications = true
    // SSH devices only. Empty for the local device.
    var host = ""
    var executable = "~/.local/bin/gh-gate"
    var sshConfig = ""

    static let symbols = ["laptopcomputer", "desktopcomputer", "macmini", "macstudio", "macpro.gen3", "server.rack"]
}

extension Device {
    /// Missing fields take their defaults, so a list saved by an older or newer version still loads.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init()
        id = try c.decode(UUID.self, forKey: .id)
        kind = try c.decode(DeviceKind.self, forKey: .kind)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? name
        symbol = try c.decodeIfPresent(String.self, forKey: .symbol) ?? symbol
        enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? enabled
        notifications = try c.decodeIfPresent(Bool.self, forKey: .notifications) ?? notifications
        host = try c.decodeIfPresent(String.self, forKey: .host) ?? host
        executable = try c.decodeIfPresent(String.self, forKey: .executable) ?? executable
        sshConfig = try c.decodeIfPresent(String.self, forKey: .sshConfig) ?? sshConfig
    }
}

/// How the app looks: like the system, or always light or dark.
enum AppearanceChoice: String, CaseIterable {
    case system, light, dark
}

enum DevicePhase: Equatable {
    /// Disabled by the user. The app does not watch the device.
    case off
    /// Local only: the reviewed gh-gate installation is missing on this Mac.
    case notInstalled
    /// Local only: enabled, but the approval service is not running.
    case stopped
    case connecting
    case online
    /// A retry is scheduled after a failure.
    case reconnecting
}

struct DeviceStatus: Equatable {
    var phase: DevicePhase = .off
    /// One short sentence for the current phase, ready to show as is.
    var message = ""
    /// Detail of the last failure. Empty when there is none.
    var error = ""
    var pending: [PendingApproval] = []
    /// False while `pending` is stale (reconnecting): rows stay visible but cannot be opened.
    var live = false
    /// A start, stop or connect is in flight.
    var busy = false
    /// Local only: whether the approval service has a live process. Nil for SSH devices.
    var serviceRunning: Bool?
    /// Local only: whether agents can reach the approval service. Nil while it starts or was not asked yet.
    /// While the app watches the service, only an answer counts, not a process that may be stuck.
    var serviceWorks: Bool? {
        switch phase {
        case .online: return true
        case .connecting: return nil
        case .off: return serviceRunning
        case .reconnecting, .stopped, .notInstalled: return false
        }
    }
}

/// A pending request together with the device it came from.
struct PendingItem: Identifiable, Equatable {
    let device: Device
    let request: PendingApproval
    /// When the request was created, or when this app first saw it if the device does not say.
    let since: Date
    /// Device id and request id. Stored, since lists ask for it on every redraw.
    let id: String
    /// Title, operation, repository and device name in lower case, for the filter field.
    let searchText: String

    init(device: Device, request: PendingApproval, since: Date) {
        self.device = device; self.request = request; self.since = since
        id = device.id.uuidString + "/" + request.id
        searchText = [request.title, request.operation, request.repo, device.name].joined(separator: " ").lowercased()
    }

    /// Oldest first, then by device position, then by request id: the order of every request list.
    static func precedes(_ a: PendingItem, _ aPosition: Int, _ b: PendingItem, _ bPosition: Int) -> Bool {
        if a.since != b.since { return a.since < b.since }
        if aPosition != bPosition { return aPosition < bPosition }
        return a.request.id < b.request.id
    }
}

/// The rows whose title, operation, repository or device name contain every word of `query`,
/// ignoring case, in their original order. One pass over the rows.
func filterPending(_ items: [PendingItem], query: String) -> [PendingItem] {
    let words = query.lowercased().split(whereSeparator: { $0 == " " || $0 == "\t" })
    guard !words.isEmpty else { return items }
    return items.filter { item in words.allSatisfy { item.searchText.contains($0) } }
}
