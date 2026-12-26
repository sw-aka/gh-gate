import Foundation
import UserNotifications

/// One banner. `userInfo` carries ids only: never a token, path or request body.
struct Banner: Equatable {
    var id: String
    var title: String
    var subtitle = ""
    var body: String
    var thread: String
    var userInfo: [String: String]
    /// Without a sound: the request already waited when the app was opened.
    var quiet = false
}

/// Posts and removes banners. Injected so tests never touch UNUserNotificationCenter.
protocol Notifier: AnyObject {
    /// A click on one of this app's banners, with that banner's `userInfo`. Main queue.
    var onClick: (([String: String]) -> Void)? { get set }
    /// `failed` runs on main when macOS refuses the banner.
    func post(_ banner: Banner, failed: @escaping () -> Void)
    func remove(_ ids: [String])
    /// Removes the banners of `thread` delivered so far, also by an earlier run, except those in `keep`.
    func removeOthers(thread: String, keep: Set<String>)
    /// Whether banners are allowed; nil while the user has not decided. `done` on main.
    func permission(_ done: @escaping (Bool?) -> Void)
    func requestPermission(_ done: @escaping (Bool) -> Void)
}

/// Banner identifiers, namespaced per device so two devices never replace each other's banners.
enum BannerID {
    static func request(_ device: UUID, _ request: String) -> String { "gh-gate-\(device.uuidString)-\(request)" }
    static func inbox(_ device: UUID) -> String { "gh-gate-\(device.uuidString)-inbox" }
    static func thread(_ device: UUID) -> String { "gh-gate-\(device.uuidString)" }
}

/// Installed `terminal-notifier`, which the approval service uses for its own local banners.
func terminalNotifierIsInstalled() -> Bool {
    ["/opt/homebrew/bin/terminal-notifier", "/usr/local/bin/terminal-notifier"].contains { FileManager.default.isExecutableFile(atPath: $0) }
}

/// The real notifier. It becomes the notification center's delegate when created, so create it
/// (through `AppModel.live()`) before the app finishes launching to receive launch clicks.
final class SystemNotifier: NSObject, Notifier, UNUserNotificationCenterDelegate {
    var onClick: (([String: String]) -> Void)?
    private var center: UNUserNotificationCenter { UNUserNotificationCenter.current() }

    override init() {
        super.init()
        center.delegate = self
    }

    func post(_ banner: Banner, failed: @escaping () -> Void) {
        let c = UNMutableNotificationContent()
        c.title = banner.title; c.subtitle = banner.subtitle; c.body = banner.body
        c.sound = banner.quiet ? nil : .default; c.threadIdentifier = banner.thread; c.userInfo = banner.userInfo
        center.add(UNNotificationRequest(identifier: banner.id, content: c, trigger: nil)) { error in
            if error != nil { DispatchQueue.main.async(execute: failed) }
        }
    }

    func remove(_ ids: [String]) {
        guard !ids.isEmpty else { return }
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }

    func removeOthers(thread: String, keep: Set<String>) {
        let asked = Date()
        center.getDeliveredNotifications { [weak self] delivered in
            // A banner posted since then belongs to a newer list.
            let old = delivered.filter { $0.request.content.threadIdentifier == thread && $0.date < asked && !keep.contains($0.request.identifier) }
            self?.remove(old.map(\.request.identifier))
        }
    }

    func permission(_ done: @escaping (Bool?) -> Void) {
        center.getNotificationSettings { settings in
            let value: Bool?
            switch settings.authorizationStatus {
            case .notDetermined: value = nil
            case .denied: value = false
            default: value = true
            }
            DispatchQueue.main.async { done(value) }
        }
    }

    func requestPermission(_ done: @escaping (Bool) -> Void) {
        center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in DispatchQueue.main.async { done(granted) } }
    }

    /// While the app is active a banner also stays in Notification Center, as it does otherwise.
    static let presentation: UNNotificationPresentationOptions = [.banner, .list, .sound]
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler(Self.presentation)
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        var info = [String: String]()
        for (key, value) in response.notification.request.content.userInfo {
            if let key = key as? String, let value = value as? String { info[key] = value }
        }
        DispatchQueue.main.async { self.onClick?(info) }
        completionHandler()
    }
}

/// Posts nothing. Used by demo mode.
final class SilentNotifier: Notifier {
    var onClick: (([String: String]) -> Void)?
    func post(_ banner: Banner, failed: @escaping () -> Void) {}
    func remove(_ ids: [String]) {}
    func removeOthers(thread: String, keep: Set<String>) {}
    func permission(_ done: @escaping (Bool?) -> Void) { DispatchQueue.main.async { done(true) } }
    func requestPermission(_ done: @escaping (Bool) -> Void) { DispatchQueue.main.async { done(true) } }
}
