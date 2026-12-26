import AppKit
import CoreServices
import ServiceManagement
import Combine

// Keep the system's status authoritative: users can change Login Items outside
// the app, and registration may require their approval in System Settings.
enum LoginItemStatus { case enabled, requiresApproval, notRegistered, notFound }
protocol LoginItemService {
    var loginStatus: LoginItemStatus { get }
    func register() throws
    func unregister() throws
}
struct SystemLoginItem: LoginItemService {
    var loginStatus: LoginItemStatus {
        switch SMAppService.mainApp.status {
        case .enabled: return .enabled
        case .requiresApproval: return .requiresApproval
        case .notRegistered: return .notRegistered
        case .notFound: return .notFound
        @unknown default: return .notFound
        }
    }
    func register() throws { try SMAppService.mainApp.register() }
    func unregister() throws { try SMAppService.mainApp.unregister() }
}

final class StartupSettings: ObservableObject {
    @Published private(set) var status: LoginItemStatus = .notRegistered
    @Published private(set) var error = ""
    private let service: LoginItemService
    var enabled: Bool { status == .enabled || status == .requiresApproval }

    init(service: LoginItemService = SystemLoginItem()) {
        self.service = service
        refresh()
    }
    func refresh() { status = service.loginStatus }
    func setEnabled(_ enabled: Bool) {
        error = ""
        do {
            if enabled { try service.register() } else { try service.unregister() }
        } catch {
            self.error = "Could not change launch at login: \(error.localizedDescription)"
        }
        refresh()
    }
    /// For an uninstall. macOS can refuse to remove a login item that never was one, which is nothing to report.
    func turnOff() { refresh(); if enabled { setEnabled(false) } }
    func shouldShowWindow(event: NSAppleEventDescriptor? = NSAppleEventManager.shared().currentAppleEvent) -> Bool {
        let loginLaunch = event?.eventID == AEEventID(kAEOpenApplication)
            && event?.paramDescriptor(forKeyword: AEKeyword(keyAEPropData))?.enumCodeValue == OSType(keyAELaunchedAsLogInItem)
        return !loginLaunch
    }
}
