import Foundation

// Reads pending approvals on this Mac through the installed CLI's companion bridge
// (`gh-gate companion serve`), run locally instead of over SSH. It is the same
// human-only helper the companion uses; this app reads only its snapshot lines and
// never asks the bridge to open or sign in. The bridge's unused loopback proxy still
// requires the normal UI login for every request.
final class PendingFeed {
    /// Read at each launch: setup can install the service while the app runs.
    let cli: () -> String
    var snapshot: (([PendingApproval]) -> Void)?
    var failed: (() -> Void)?
    private var process: Process?
    private var writer: FileHandle?
    private var buffer = Data()
    private var wanted = false
    private var attempts = 0
    private var retry: DispatchWorkItem?
    // The bridge repeats its snapshot every few seconds, or every 25 s when it agreed to that.
    // Silence for much longer means it is stuck.
    private var silence = 10.0
    private var watchdog: DispatchWorkItem?
    private var generation = UUID()

    init(cli: @escaping () -> String) { self.cli = cli }

    func start() {
        guard !wanted else { return }
        wanted = true; attempts = 0; launch()
    }

    func stop() {
        wanted = false; retry?.cancel(); retry = nil; generation = UUID(); teardown()
    }

    private func launch() {
        guard wanted, process == nil else { return }
        let token = UUID(); generation = token
        let p = Process(); p.executableURL = URL(fileURLWithPath: cli()); p.arguments = ["companion", "serve"]
        let input = Pipe(), output = Pipe()
        p.standardInput = input; p.standardOutput = output; p.standardError = FileHandle.nullDevice
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            // At EOF the handler fires repeatedly with empty data; stop it. The termination handler retries.
            if data.isEmpty { handle.readabilityHandler = nil; return }
            DispatchQueue.main.async { self?.receive(data, token) }
        }
        p.terminationHandler = { [weak self] _ in DispatchQueue.main.async { self?.lost(token) } }
        process = p; writer = input.fileHandleForWriting; buffer = Data(); silence = 10; arm(token, seconds: 30)
        do {
            try p.run()
            var line = try JSONSerialization.data(withJSONObject: ["type": "init", "version": 1, "localPort": try freeLoopbackPort(), "challenge": nonce()])
            line.append(10)
            try writer?.write(contentsOf: line)
        } catch { lost(token) }
    }

    private func receive(_ data: Data, _ token: UUID) {
        guard token == generation, !data.isEmpty else { return } // EOF: the termination handler retries.
        buffer.append(data)
        guard buffer.count <= 4 * 1024 * 1024 else { lost(token); return }
        while let end = buffer.firstIndex(of: 10) {
            let line = Data(buffer[..<end]); buffer.removeSubrange(...end)
            guard let message = try? BridgeMessage.parse(line) else { lost(token); return }
            if let request = message.quieter {
                // A failed write means the bridge is ending; its end is reported by itself.
                if (try? writer?.write(contentsOf: request)) != nil { silence = 60 }
            }
            if message.type == "snapshot", let rows = message.pending { attempts = 0; arm(token, seconds: silence); snapshot?(rows) }
        }
    }

    private func arm(_ token: UUID, seconds: Double) {
        watchdog?.cancel()
        let job = DispatchWorkItem { [weak self] in self?.lost(token) }; watchdog = job
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: job)
    }

    private func lost(_ token: UUID) {
        guard token == generation else { return }
        generation = UUID(); teardown(); failed?()
        guard wanted else { return }
        attempts += 1
        let job = DispatchWorkItem { [weak self] in self?.launch() }; retry = job
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.pause(after: attempts), execute: job)
    }

    /// The service is on this Mac, so asking again costs little, and a start on a busy Mac is noticed soon.
    static func pause(after attempts: Int) -> TimeInterval { min(3, 0.25 * pow(2, Double(min(attempts, 7)))) }

    private func teardown() {
        watchdog?.cancel(); watchdog = nil
        try? writer?.close(); writer = nil
        guard let p = process else { return }
        process = nil
        (p.standardOutput as? Pipe)?.fileHandleForReading.readabilityHandler = nil
        p.terminationHandler = nil
        // Closing stdin lets the bridge end its daemon session and exit; signal only a bridge that lingers.
        if p.isRunning {
            let pid = p.processIdentifier
            DispatchQueue.global().asyncAfter(deadline: .now() + 2) { if p.isRunning { p.terminate() } }
            DispatchQueue.global().asyncAfter(deadline: .now() + 4) { if p.isRunning { kill(pid, SIGKILL) } }
        }
    }
}
