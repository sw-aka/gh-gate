import AppKit

// NSApplication without a storyboard needs an explicit main menu for Cmd-Q,
// text editing, About, Hide and the standard Window menu. The menu bar shows it
// only while the window is open and the app has a Dock icon.
//
// Every action the window offers by mouse is here too (of the requests, the oldest), with a key where one fits:
// the View menu lists the devices and the Device menu acts on the device shown.
// The View and Device menus are rebuilt each time they open (`AppDelegate.menuNeedsUpdate`).

/// Tags of the Device menu's items, read by `AppDelegate.validateMenuItem`.
enum DeviceMenuItem: Int {
    case openInbox = 1, toggle, retry, moveUp, moveDown, remove
}

/// Built once; `AppDelegate` keeps the menus whose items change.
struct AppMenus {
    let view: NSMenu
    let device: NSMenu
    /// How many fixed items start the View menu, before the device list.
    let viewFixedItems: Int
}

func installAppMenus(_ delegate: AppDelegate) -> AppMenus {
    let name = "gh-gate"
    let main = NSMenu()
    func submenu(_ title: String) -> NSMenu {
        let item = NSMenuItem(); main.addItem(item)
        let menu = NSMenu(title: title); item.submenu = menu
        return menu
    }
    @discardableResult
    func add(_ menu: NSMenu, _ title: String, _ action: Selector, _ key: String, _ modifiers: NSEvent.ModifierFlags = .command,
             own: Bool = false, tag: Int = 0) -> NSMenuItem {
        let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
        item.keyEquivalentModifierMask = modifiers
        item.tag = tag
        if own { item.target = delegate }
        return item
    }
    let app = submenu(name)
    add(app, "About \(name)", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), "")
    app.addItem(.separator())
    add(app, "Settings…", #selector(AppDelegate.showSettings), ",", own: true)
    let pause = NSMenu(title: "Pause Notifications")
    for (title, tag) in [("Pause for 1 Hour", 1), ("Pause for 4 Hours", 4), ("Pause Until Tomorrow", 24)] {
        add(pause, title, #selector(AppDelegate.pauseNotifications(_:)), "", own: true, tag: tag)
    }
    pause.addItem(.separator())
    add(pause, "Resume Notifications", #selector(AppDelegate.resumeNotifications), "", own: true)
    app.addItem(withTitle: "Pause Notifications", action: nil, keyEquivalent: "").submenu = pause
    app.addItem(.separator())
    add(app, "Hide \(name)", #selector(NSApplication.hide(_:)), "h")
    add(app, "Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option])
    add(app, "Show All", #selector(NSApplication.unhideAllApplications(_:)), "")
    app.addItem(.separator())
    add(app, "Quit \(name)", #selector(NSApplication.terminate(_:)), "q")

    let file = submenu("File")
    add(file, "Add Device…", #selector(AppDelegate.addDevice), "n", own: true)
    add(file, "Review Oldest Request", #selector(AppDelegate.reviewOldest), "r", [.command, .shift], own: true)
    file.addItem(.separator())
    add(file, "Close Window", #selector(NSWindow.performClose(_:)), "w")

    let edit = submenu("Edit")
    for (title, action, key) in [("Undo", "undo:", "z"), ("Redo", "redo:", "Z"), ("Cut", "cut:", "x"), ("Copy", "copy:", "c"), ("Paste", "paste:", "v"), ("Select All", "selectAll:", "a")] {
        add(edit, title, Selector(action), key)
        if title == "Redo" { edit.addItem(.separator()) }
    }
    edit.addItem(.separator())
    add(edit, "Filter Requests…", #selector(AppDelegate.findRequests), "f", own: true)

    let view = submenu("View")
    add(view, "Requests", #selector(AppDelegate.showRequests), "1", own: true)
    add(view, "Settings", #selector(AppDelegate.showSettings), "2", own: true)
    add(view, "Setup", #selector(AppDelegate.showSetup), "", own: true)
    view.addItem(.separator())
    view.delegate = delegate

    let device = submenu("Device")
    add(device, "Open Inbox", #selector(AppDelegate.openSelectedInbox), "o", [.command, .shift], own: true, tag: DeviceMenuItem.openInbox.rawValue)
    add(device, "Switch Off", #selector(AppDelegate.toggleSelectedDevice), "e", [.command, .shift], own: true, tag: DeviceMenuItem.toggle.rawValue)
    add(device, "Retry Now", #selector(AppDelegate.retrySelectedDevice), "r", own: true, tag: DeviceMenuItem.retry.rawValue)
    device.addItem(.separator())
    // Up and down arrow (NSUpArrowFunctionKey, NSDownArrowFunctionKey): reorder without dragging.
    add(device, "Move Up", #selector(AppDelegate.moveSelectedDeviceUp), "\u{F700}", [.command, .option], own: true, tag: DeviceMenuItem.moveUp.rawValue)
    add(device, "Move Down", #selector(AppDelegate.moveSelectedDeviceDown), "\u{F701}", [.command, .option], own: true, tag: DeviceMenuItem.moveDown.rawValue)
    device.addItem(.separator())
    add(device, "Remove Device…", #selector(AppDelegate.removeSelectedDevice), "\u{8}", own: true, tag: DeviceMenuItem.remove.rawValue)
    device.delegate = delegate

    let window = submenu("Window")
    add(window, "Minimize", #selector(NSWindow.performMiniaturize(_:)), "m")
    add(window, "Zoom", #selector(NSWindow.performZoom(_:)), "")
    NSApp.windowsMenu = window
    NSApp.mainMenu = main
    return AppMenus(view: view, device: device, viewFixedItems: view.items.count)
}
