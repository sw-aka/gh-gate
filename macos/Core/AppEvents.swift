import AppKit
import Network

/// Whether macOS asks the app to quit because the user logs out, restarts or shuts down.
func isLoggingOut(event: NSAppleEventDescriptor? = NSAppleEventManager.shared().currentAppleEvent) -> Bool {
    func code(_ text: String) -> UInt32 { text.utf8.reduce(0) { $0 << 8 | UInt32($1) } }
    guard let event, event.eventID == code("quit") else { return false }
    // kAEQuitReason, with one of kAELogOut, kAEReallyLogOut, kAERestart, kAEShowRestartDialog, kAEShutDown, kAEShowShutdownDialog.
    let reason = event.attributeDescriptor(forKeyword: code("why?")) ?? event.paramDescriptor(forKeyword: code("why?"))
    return ["logo", "rlgo", "rest", "rrst", "shut", "rsdn"].map(code).contains(reason?.enumCodeValue ?? 0)
}

/// The text field that Cmd-Delete belongs to, or nil when the key press means the menu item.
func textToDelete(_ event: NSEvent?, focus: NSResponder?) -> NSTextView? {
    guard let event, event.type == .keyDown, event.keyCode == 51, let text = focus as? NSTextView, text.isEditable else { return nil }
    return text
}

/// Tells when the network comes back or changes, once per change.
final class NetworkWatch {
    private let monitor = NWPathMonitor()
    private var job: DispatchWorkItem?
    private var first = true
    init(changed: @escaping () -> Void) {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            // The first report only describes the present.
            if self.first { self.first = false; return }
            self.job?.cancel()
            guard path.status == .satisfied else { return }
            // Joining a network reports several steps.
            let job = DispatchWorkItem(block: changed); self.job = job
            DispatchQueue.main.asyncAfter(deadline: .now() + 1, execute: job)
        }
        monitor.start(queue: .main)
    }
}
