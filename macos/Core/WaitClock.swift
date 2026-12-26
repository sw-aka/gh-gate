import Combine
import Foundation

/// One clock for every waiting time on screen: a single timer instead of one per row. Rows read
/// `now` while they are visible; lazy lists create only those rows. It runs only while the window
/// or the popover can be seen.
final class WaitClock: ObservableObject {
    static let shared = WaitClock()
    @Published private(set) var now = Date()
    private var timer: Timer?
    private var places = Set<String>()
    var running: Bool { timer != nil }

    /// `place` ("window" or "popover") can be seen now, or no longer.
    func show(_ place: String, _ visible: Bool) {
        if visible { places.insert(place) } else { places.remove(place) }
        guard running == places.isEmpty else { return }
        timer?.invalidate(); timer = nil
        guard !places.isEmpty else { return }
        now = Date()
        let timer = Timer(timeInterval: 30, repeats: true) { [weak self] _ in self?.now = Date() }
        timer.tolerance = 5
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }
}
