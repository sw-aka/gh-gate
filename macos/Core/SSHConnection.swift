import AppKit

/// The last 4 KB a program wrote to its error output. Kept in memory to say why ssh ended, never logged.
final class ErrorTail {
    let pipe = Pipe()
    private(set) var text = ""
    private var bytes = Data()
    private var closed = false
    private var waiting: (() -> Void)?
    init() {
        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            DispatchQueue.main.async { self?.add(data) }
        }
    }
    private func add(_ data: Data) {
        guard data.isEmpty else { bytes = Data((bytes + data).suffix(4096)); return }
        closed = true; finish()
    }
    private func finish() { text = String(decoding: bytes, as: UTF8.self); waiting?(); waiting = nil }
    /// Calls `done` once everything is read. A program ssh started may keep the pipe open, so not for long.
    func whenRead(_ done: @escaping () -> Void) {
        waiting = done
        if closed { finish() } else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.finish() } }
    }
    func stop() { pipe.fileHandleForReading.readabilityHandler = nil; waiting = nil }
}

final class SSHConnection {
    private static var usedOrigins = Set<Int>()
    let settings: SSHSettings
    var bridge: Process?; var tunnel: Process?; var writer: FileHandle?
    var ready: (() -> Void)?; var snapshot: (([PendingApproval]) -> Void)?; var failed: ((String) -> Void)?
    // Headless acceptance can inspect a login without launching a browser.
    var browser: ((Int, String, String) throws -> Void)?
    var buffer = Data(); var stopped = false; var port = 0
    var challenge = nonce(); var proof = ""; var verified = false; var remotePort = 0
    var latest: [PendingApproval] = []; var expected = [String:String](); var deadline: DispatchWorkItem?
    var session: URLSession
    /// Tests use a stand-in for ssh and a shorter wait.
    var ssh = URL(fileURLWithPath: "/usr/bin/ssh"); var handshake: TimeInterval = 25
    private let bridgeErrors = ErrorTail(), tunnelErrors = ErrorTail()
    private var reported = false
    init(settings: SSHSettings) {
        self.settings = settings
        let config = URLSessionConfiguration.ephemeral; config.connectionProxyDictionary = [:]
        config.httpShouldSetCookies = false; config.urlCache = nil; config.timeoutIntervalForRequest = 3
        session = URLSession(configuration: config)
    }
    func start() {
        do {
            var selected: Int?
            for _ in 0..<64 {
                let candidate = try freeLoopbackPort()
                if !Self.usedOrigins.contains(candidate) { selected = candidate; break }
            }
            guard let selected = selected else { throw CompanionFailure.invalidPort }
            port = selected
            let process = Process(); bridge = process; process.executableURL = ssh; process.arguments = sshArguments(settings)
            let input = Pipe(), output = Pipe(); writer = input.fileHandleForWriting
            process.standardInput = input; process.standardOutput = output; process.standardError = bridgeErrors.pipe
            output.fileHandleForReading.readabilityHandler = { [weak self] handle in
                let data = handle.availableData
                if data.isEmpty { handle.readabilityHandler = nil }
                DispatchQueue.main.async { self?.receive(data) }
            }
            process.terminationHandler = { [weak self] p in DispatchQueue.main.async { self?.bridgeEnded(p.terminationStatus) } }
            try process.run(); send(["type":"init", "version":1, "localPort":port, "challenge":challenge])
            limit("SSH handshake timed out. Check the host key, SSH login and remote daemon.")
        } catch { fail("Could not start SSH. Check the connection settings.") }
    }
    /// Each of the two logins gets the whole time: one may take long, for example over a slow jump host.
    private func limit(_ message: String) {
        deadline?.cancel()
        let timeout = DispatchWorkItem { [weak self] in self?.fail(message) }; deadline = timeout
        DispatchQueue.main.asyncAfter(deadline:.now()+handshake, execute:timeout)
    }
    private func bridgeEnded(_ code: Int32) {
        bridgeErrors.whenRead { [weak self] in
            guard let self = self else { return }
            self.fail(sshProblem(self.settings, code: code, errors: self.bridgeErrors.text))
        }
    }
    private func tunnelEnded() {
        tunnelErrors.whenRead { [weak self] in
            guard let self = self else { return }
            let text = self.tunnelErrors.text.lowercased()
            self.fail(text.contains("forward") || text.contains("already in use")
                ? "SSH tunnel stopped. A local port may be occupied or SSH forwarding unavailable."
                : sshProblem(self.settings, code: nil, errors: text))
        }
    }
    /// The connection closed. ssh normally ends right after and says why; this is for when it does not.
    private func closed() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in self?.fail("The SSH connection closed.") }
    }
    func send(_ object: [String:Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject:object) else { return }
        data.append(10); send(data)
    }
    func send(_ line: Data) {
        do { try writer?.write(contentsOf:line) } catch { closed() }
    }
    func receive(_ data: Data) {
        guard !stopped else { return }
        guard !data.isEmpty else { closed(); return }
        buffer.append(data)
        guard buffer.count <= 4 * 1024 * 1024 else { fail("Invalid SSH bridge response."); return }
        while let end = buffer.firstIndex(of:10) {
            let line = Data(buffer[..<end]); buffer.removeSubrange(...end)
            do { try handle(BridgeMessage.parse(line)) } catch { fail("Invalid SSH bridge response. Update gh-gate on both Macs together."); return }
        }
    }
    func handle(_ m: BridgeMessage) throws {
        switch m.type {
        case "ready":
            guard remotePort == 0, m.challenge == challenge else { throw CompanionFailure.invalidMessage }
            remotePort = m.remotePort!; proof = m.proof!
            if let request = m.quieter { send(request) }
            let process = Process(); tunnel = process; process.executableURL = ssh
            process.arguments = sshArguments(settings, tunnel:(port,remotePort))
            process.standardInput = FileHandle.nullDevice; process.standardOutput = FileHandle.nullDevice; process.standardError = tunnelErrors.pipe
            process.terminationHandler = { [weak self] _ in DispatchQueue.main.async { self?.tunnelEnded() } }
            limit("Could not verify the SSH tunnel. No login was sent.")
            try process.run(); verify()
        case "snapshot": latest = m.pending!; if verified { snapshot?(latest) }
        case "open":
            guard verified, let wanted = expected.removeValue(forKey:m.nonce!), wanted == m.route else { throw CompanionFailure.invalidMessage }
            if let browser = browser { try browser(port,m.token!,m.route!) }
            else { try openBrowser(token:m.token!,route:m.route!) }
        default: throw CompanionFailure.invalidMessage
        }
    }
    /// Asks until the tunnel answers. The handshake limit ends it.
    func verify() {
        guard !stopped else { return }
        let url = URL(string:"http://127.0.0.1:\(port)/api/hello?c=\(challenge)")!
        session.dataTask(with:url) { [weak self] data,response,error in
            DispatchQueue.main.async {
                guard let self = self, !self.stopped else { return }
                if let data = data, let obj = try? JSONSerialization.jsonObject(with:data) as? [String:Any],
                   (response as? HTTPURLResponse)?.statusCode == 200, obj["mac"] as? String == self.proof,
                   self.tunnel?.isRunning == true {
                    Self.usedOrigins.insert(self.port)
                    self.verified = true; self.deadline?.cancel(); self.ready?(); self.snapshot?(self.latest)
                } else if let response = response as? HTTPURLResponse, response.statusCode == 200, error == nil {
                    self.fail("The forwarded server failed identity verification. No login was sent.")
                } else {
                    DispatchQueue.main.asyncAfter(deadline:.now()+0.25) { [weak self] in self?.verify() }
                }
            }
        }.resume()
    }
    func open(_ id: String?) {
        guard verified, !stopped, id == nil || hex(id,12), expected.count < 8 else { return }
        let n = nonce(); expected[n] = id.map { "/r/" + $0 } ?? "/"
        send(["type":"open", "id":id as Any? ?? NSNull(), "nonce":n])
    }
    func openBrowser(token: String, route: String) throws {
        // Tokens never enter process arguments, notification payloads or logs.
        let root = FileManager.default.urls(for:.applicationSupportDirectory,in:.userDomainMask)[0].appendingPathComponent("com.alldeploy.gh-gate-macos/launch",isDirectory:true)
        try FileManager.default.createDirectory(at:root,withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
        for f in (try? FileManager.default.contentsOfDirectory(at:root,includingPropertiesForKeys:[.contentModificationDateKey])) ?? [] {
            if let date = try? f.resourceValues(forKeys:[.contentModificationDateKey]).contentModificationDate, Date().timeIntervalSince(date) > 3600 { try? FileManager.default.removeItem(at:f) }
        }
        let target = root.appendingPathComponent(nonce()+".html")
        let bytes = Data(try launchHTML(port:port,token:token,route:route).utf8)
        guard FileManager.default.createFile(atPath:target.path,contents:bytes,attributes:[.posixPermissions:0o600]) else { throw CompanionFailure.disconnected }
        NSWorkspace.shared.open(target)
    }
    /// Reports the first problem only: the end of one ssh often ends the other.
    func fail(_ message: String) { guard !stopped, !reported else { return }; reported = true; deadline?.cancel(); failed?(message) }
    func stop() {
        guard !stopped else { return }; stopped = true; deadline?.cancel(); expected.removeAll(); writer?.closeFile(); writer = nil
        session.invalidateAndCancel(); bridgeErrors.stop(); tunnelErrors.stop()
        for p in [bridge,tunnel].compactMap({ $0 }) {
            if let output = p.standardOutput as? Pipe { output.fileHandleForReading.readabilityHandler = nil }
            p.terminationHandler = nil
            if p.isRunning { p.terminate(); let pid = p.processIdentifier; DispatchQueue.global().asyncAfter(deadline:.now()+2) { if p.isRunning { kill(pid,SIGKILL) } } }
        }
    }
}

/// The old Companion app wrote its browser launch files (each holds a one-minute login token) to
/// its own folder. Nothing cleans that folder once the app is replaced, so remove it at launch.
func removeLegacyLaunchFiles() {
    let old = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("gh-gate-companion/launch", isDirectory: true)
    try? FileManager.default.removeItem(at: old)
}
