import Foundation

/// Decides whether macOS asking for the app's window (a launch or a reopen) really means the window.
/// A click on a banner also activates the app, and macOS then sends the same launch or reopen event
/// as opening the app by hand. The click arrives separately, before or after that event, so the
/// window waits a moment and stays closed when a click explains the event. Main queue only.
final class WindowGate {
    /// How long the window waits for a click, long enough for one that arrives after the event.
    static let wait: TimeInterval = 0.3
    /// How long after a click a launch or reopen still belongs to it.
    static let clickAge: TimeInterval = 1

    var show: (() -> Void)?
    private let now: () -> Date
    private let schedule: Scheduler
    private var lastClick: Date?
    private var job: DispatchWorkItem?

    init(now: @escaping () -> Date = Date.init, schedule: @escaping Scheduler = mainScheduler) {
        self.now = now; self.schedule = schedule
    }

    /// macOS launched or reopened the app.
    func opened() {
        if let click = lastClick, abs(now().timeIntervalSince(click)) < Self.clickAge { return }
        job?.cancel()
        let job = DispatchWorkItem { [weak self] in self?.job = nil; self?.show?() }
        self.job = job
        schedule(Self.wait, job)
    }

    /// The user clicked one of the app's banners.
    func bannerClicked() {
        lastClick = now()
        job?.cancel(); job = nil
    }
}
