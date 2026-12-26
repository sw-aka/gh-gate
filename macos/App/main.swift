import AppKit

// A pending-feed or SSH bridge that exits early must not kill the app with SIGPIPE on write.
signal(SIGPIPE, SIG_IGN)
let app = NSApplication.shared
let delegate = AppDelegate(demo: CommandLine.arguments.contains("--demo"))
app.delegate = delegate
// Menu bar only until the window is shown; see AppDelegate.applyActivationPolicy.
app.setActivationPolicy(.accessory)
app.run()
