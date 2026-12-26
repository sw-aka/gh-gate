import Foundation

/// The parts of `UserDefaults` the app uses, so demo mode can keep everything in memory.
protocol KeyValueStore: AnyObject {
    func object(forKey defaultName: String) -> Any?
    func data(forKey defaultName: String) -> Data?
    func set(_ value: Any?, forKey defaultName: String)
}
extension UserDefaults: KeyValueStore {}

/// In-memory store for demo mode and tests.
final class MemoryStore: KeyValueStore {
    private var values = [String: Any]()
    func object(forKey defaultName: String) -> Any? { values[defaultName] }
    func data(forKey defaultName: String) -> Data? { values[defaultName] as? Data }
    func set(_ value: Any?, forKey defaultName: String) { values[defaultName] = value }
}

/// Keys in the app's defaults domain.
enum StoreKey {
    static let devices = "devices"
    /// A copy of a saved device list this version could not fully read, kept instead of being overwritten.
    static let unreadableDevices = "devicesUnreadable"
    /// Set once the first-run migration has run, so it never runs again.
    static let migrated = "migratedFromCompanion"
    static let keepServiceOnQuit = "keepServiceOnQuit"
    static let showDockIcon = "showDockIcon"
    static let appearance = "appearance"
    static let notificationsPausedUntil = "notificationsPausedUntil"
    /// The old gh-gate app's preference, in the same defaults domain.
    static let legacyStopOnQuit = "stopOnQuit"
    /// The old Companion app's saved connection, in `com.alldeploy.gh-gate-companion`.
    static let legacyConnection = "connection"
    static let legacyDomain = "com.alldeploy.gh-gate-companion"
}

/// Loads and saves devices and runs the one-time migration from the two old apps.
struct DeviceStore {
    let defaults: KeyValueStore
    let legacy: KeyValueStore?

    /// The saved devices with exactly one local device first, or a first-run list (migrated once).
    func load(localInstalled: () -> Bool, computerName: () -> String) -> [Device] {
        if let data = defaults.data(forKey: StoreKey.devices) {
            let (saved, complete) = decode(data)
            let devices = saved.map { normalized($0, computerName: computerName) }
            let used = Set((devices ?? []).map(\.id))
            // Entries this version cannot read or use are skipped, never silently destroyed.
            if !complete || saved?.contains(where: { !used.contains($0.id) }) == true { defaults.set(data, forKey: StoreKey.unreadableDevices) }
            if let devices = devices { return devices }
        }
        var devices = [Device(kind: .local, name: defaultLocalName(computerName()), symbol: "laptopcomputer",
                              enabled: localInstalled(), notifications: true, host: "", executable: "", sshConfig: "")]
        if defaults.object(forKey: StoreKey.migrated) == nil, let remote = migratedRemote(localName: devices[0].name) {
            devices.append(remote)
        }
        defaults.set(true, forKey: StoreKey.migrated)
        save(devices)
        return devices
    }

    /// Decodes entry by entry: one unreadable device must not cost the others. Nil when the value is not a list.
    private func decode(_ data: Data) -> (devices: [Device]?, complete: Bool) {
        guard let entries = (try? JSONSerialization.jsonObject(with: data)) as? [Any] else { return (nil, false) }
        var decoded = [Device](), complete = true
        for entry in entries {
            if let one = try? JSONSerialization.data(withJSONObject: entry), let device = try? JSONDecoder().decode(Device.self, from: one) {
                decoded.append(device)
            } else { complete = false }
        }
        // An id seen twice is damage too: every device is looked up by its id. The local device keeps its
        // id wherever it sits in the list, so a remote entry with the same id never displaces it.
        let local = decoded.firstIndex { $0.kind == .local }
        var ids = Set<UUID>(), devices = [Device]()
        if let local = local { ids.insert(decoded[local].id) }
        for (index, device) in decoded.enumerated() {
            if index == local || ids.insert(device.id).inserted { devices.append(device) } else { complete = false }
        }
        return (devices, complete)
    }

    func save(_ devices: [Device]) {
        if let data = try? JSONEncoder().encode(devices) { defaults.set(data, forKey: StoreKey.devices) }
    }

    /// `keepServiceOnQuit`, migrated from the old app's `stopOnQuit` (default: stop the service).
    func keepServiceOnQuit() -> Bool {
        if let keep = defaults.object(forKey: StoreKey.keepServiceOnQuit) as? Bool { return keep }
        let keep = !((defaults.object(forKey: StoreKey.legacyStopOnQuit) as? Bool) ?? true)
        defaults.set(keep, forKey: StoreKey.keepServiceOnQuit)
        return keep
    }

    private func normalized(_ saved: [Device], computerName: () -> String) -> [Device] {
        var local = saved.first { $0.kind == .local }
            ?? Device(kind: .local, name: defaultLocalName(computerName()), symbol: "laptopcomputer", enabled: false, host: "", executable: "", sshConfig: "")
        local.host = ""; local.executable = ""; local.sshConfig = ""
        // Never connect a remote whose stored fields would not pass validation.
        let remotes = saved.filter { $0.kind == .ssh && $0.id != local.id && (try? SSHSettings(device: $0).validate()) != nil }
        return [local] + remotes
    }

    private func migratedRemote(localName: String) -> Device? {
        struct Legacy: Decodable { var host: String?; var executable: String?; var sshConfig: String?; var connectAtLaunch: Bool? }
        guard let data = legacy?.data(forKey: StoreKey.legacyConnection), let old = try? JSONDecoder().decode(Legacy.self, from: data) else { return nil }
        let settings = SSHSettings(host: old.host ?? "", executable: old.executable ?? "~/.local/bin/gh-gate", sshConfig: old.sshConfig ?? "")
        guard (try? settings.validate()) != nil else { return nil }
        var name = String(settings.host.prefix(40))
        if name.lowercased() == localName.lowercased() { name = String(settings.host.prefix(33)) + " (SSH)" }
        // The old app connected at launch only when asked to; keep that choice.
        return Device(kind: .ssh, name: name, symbol: "laptopcomputer", enabled: old.connectAtLaunch ?? false, notifications: true,
                      host: settings.host, executable: settings.executable, sshConfig: settings.sshConfig)
    }
}

func defaultLocalName(_ computerName: String) -> String {
    let trimmed = computerName.trimmingCharacters(in: .whitespacesAndNewlines)
        .unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }
    let name = String(String.UnicodeScalarView(trimmed).prefix(40))
    return name.isEmpty ? "This Mac" : name
}
