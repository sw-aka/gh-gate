import Foundation
import Darwin

/// The SSH connection fields of a remote device, validated before they reach ssh.
struct SSHSettings: Codable, Equatable {
    var host = ""
    var executable = "~/.local/bin/gh-gate"
    var sshConfig = ""
    init(host: String = "", executable: String = "~/.local/bin/gh-gate", sshConfig: String = "") {
        self.host = host; self.executable = executable; self.sshConfig = sshConfig
    }
    init(device: Device) { self.init(host: device.host, executable: device.executable, sshConfig: device.sshConfig) }
    var profileID: String {
        // A deterministic array encoding binds notification clicks to their saved host.
        String(data: try! JSONSerialization.data(withJSONObject:[host,executable,sshConfig]), encoding:.utf8)!
    }
    func validate() throws {
        guard host.range(of: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", options: .regularExpression) != nil,
              (executable.hasPrefix("/") || executable.hasPrefix("~/")), executable.utf8.count <= 1024,
              !executable.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }),
              (sshConfig.isEmpty || sshConfig.hasPrefix("/")), sshConfig.utf8.count <= 1024,
              !sshConfig.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) else { throw CompanionFailure.invalidConfiguration }
    }
    var remoteCommand: String {
        let path = executable.hasPrefix("~/") ? String(executable.dropFirst(2)) : executable
        return "exec " + (executable.hasPrefix("~/") ? "\"$HOME\"/" : "") + shellQuoted(path) + " companion serve"
    }
}

func shellQuoted(_ text: String) -> String { "'" + text.replacingOccurrences(of: "'", with: "'\\''") + "'" }

enum CompanionFailure: Error { case invalidConfiguration, invalidMessage, invalidPort, disconnected }
struct PendingApproval: Codable, Equatable {
    let id: String; let repo: String; let title: String; let operation: String
    /// ISO 8601 creation time, when the bridge sends one (validated by `BridgeMessage.parse`).
    let createdAt: String?
    init(id: String, repo: String, title: String, operation: String, createdAt: String? = nil) {
        self.id = id; self.repo = repo; self.title = title; self.operation = operation; self.createdAt = createdAt
    }
    var createdDate: Date? { createdAt.flatMap(isoTimestamp) }
}
/// A pattern compiled once. A snapshot checks every row on each update, and compiling the same
/// pattern for every row and field made a 10,000-row snapshot take seconds on the main thread.
final class Pattern {
    private let regex: NSRegularExpression
    init(_ pattern: String) { regex = try! NSRegularExpression(pattern: pattern) }
    /// Whether the whole of `s` matches. For the anchored patterns used here this is the meaning of
    /// `s.range(of: pattern, options: .regularExpression) != nil`; NSRegularExpression alone would also
    /// let `$` match before a final newline.
    func matches(_ s: String) -> Bool {
        let whole = NSRange(s.startIndex..., in: s)
        return regex.firstMatch(in: s, range: whole)?.range == whole
    }
}
private let isoPattern = Pattern("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$")
private let repoPattern = Pattern("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
private let hexPattern = Pattern("^[a-f0-9]+$")
// ISO8601DateFormatter is thread safe; making one per row was the other half of the cost.
private let isoPlain: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime]; return f }()
private let isoFractional: ISO8601DateFormatter = { let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f }()
/// Results of `isoTimestamp`. Every snapshot repeats the creation times of the requests still
/// pending, and the formatter costs about a tenth of a millisecond per call, so a snapshot of
/// thousands of rows would otherwise spend most of a second on the main thread every two seconds.
private var isoCache = [String: Date?]()
private let isoCacheLock = NSLock()
/// Entries kept before the cache starts over: five devices with full 10,000-row snapshots.
let isoCacheLimit = 50000
/// Parses the bridge's creation time: ISO 8601 with optional fractional seconds, at most 40 characters.
func isoTimestamp(_ s: String) -> Date? {
    guard s.utf8.count <= 40 else { return nil }
    isoCacheLock.lock()
    if let known = isoCache[s] { isoCacheLock.unlock(); return known }
    isoCacheLock.unlock()
    let date = isoPattern.matches(s) ? (s.contains(".") ? isoFractional : isoPlain).date(from: s) : nil
    isoCacheLock.lock()
    if isoCache.count >= isoCacheLimit { isoCache.removeAll(keepingCapacity: true) }
    isoCache[s] = .some(date)
    isoCacheLock.unlock()
    return date
}
struct BridgeMessage: Decodable {
    let type: String
    let version: Int?
    let remotePort: Int?
    let challenge: String?
    let proof: String?
    let pending: [PendingApproval]?
    let nonce: String?
    let token: String?
    let route: String?
    /// In `ready`: the most seconds between snapshots that this bridge offers. Older ones offer nothing.
    let heartbeat: Int?
    /// The line that accepts that offer, or nil. A bridge that offers nothing would refuse it.
    var quieter: Data? {
        guard type == "ready", let heartbeat, (1...25).contains(heartbeat) else { return nil }
        return Data("{\"type\":\"heartbeat\",\"seconds\":\(heartbeat)}\n".utf8)
    }
    static func parse(_ data: Data) throws -> BridgeMessage {
        guard data.count <= 4 * 1024 * 1024 else { throw CompanionFailure.invalidMessage }
        let m = try JSONDecoder().decode(BridgeMessage.self, from: data)
        switch m.type {
        case "ready":
            guard m.version == 1, let port = m.remotePort, (1...65535).contains(port), hex(m.challenge, 32), hex(m.proof, 64) else { throw CompanionFailure.invalidMessage }
        case "snapshot":
            guard let pending = m.pending, pending.count <= 10000,
                  Set(pending.map(\.id)).count == pending.count,
                  pending.allSatisfy({ hex($0.id, 12) && $0.repo.utf8.count <= 200 && $0.title.count <= 160 && $0.operation.count <= 100 &&
                      repoPattern.matches($0.repo) &&
                      ($0.createdAt == nil || isoTimestamp($0.createdAt!) != nil) &&
                      !($0.title + $0.operation).unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) }) else { throw CompanionFailure.invalidMessage }
        case "open":
            guard hex(m.nonce, 32), let token = m.token,
                  token.range(of: "^[0-9]{1,15}\\.[0-9a-f]{32}\\.[0-9a-f]{64}$", options: .regularExpression) != nil,
                  let route = m.route, route == "/" || route.range(of: "^/r/[0-9a-f]{12}$", options: .regularExpression) != nil else { throw CompanionFailure.invalidMessage }
        default: throw CompanionFailure.invalidMessage
        }
        return m
    }
}
func hex(_ s: String?, _ n: Int) -> Bool {
    guard let s = s else { return false }
    return s.utf8.count == n && hexPattern.matches(s)
}
func nonce() -> String { UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased() }
func freeLoopbackPort() throws -> Int {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else { throw CompanionFailure.invalidPort }; defer { close(fd) }
    var a = sockaddr_in(); a.sin_len = UInt8(MemoryLayout<sockaddr_in>.size); a.sin_family = sa_family_t(AF_INET)
    a.sin_addr.s_addr = inet_addr("127.0.0.1"); a.sin_port = 0
    let rc = withUnsafePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
    guard rc == 0 else { throw CompanionFailure.invalidPort }
    var len = socklen_t(MemoryLayout<sockaddr_in>.size)
    let result = withUnsafeMutablePointer(to: &a) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(fd, $0, &len) } }
    guard result == 0 else { throw CompanionFailure.invalidPort }
    return Int(UInt16(bigEndian: a.sin_port))
}
/// Said of a Mac that is asleep or offline. `SSHSession` then retries less often.
func sshUnreachable(_ host: String) -> String { "\(host) cannot be reached. Check that it is awake and online." }
/// Why ssh ended, from its exit code and the end of its error output.
func sshProblem(_ settings: SSHSettings, code: Int32?, errors: String) -> String {
    let host = settings.host
    // ssh itself ends with 255. Any other code comes from the command on the other Mac.
    if code == 127 { return "gh-gate was not found at \(settings.executable) on \(host)." }
    if let code, code != 255 { return "gh-gate on \(host) did not answer. Check that its approval service is running." }
    let text = errors.lowercased()
    if text.contains("host key verification failed") || text.contains("host identification has changed") {
        return "The host key of \(host) is unknown or has changed. Run ssh \(settings.sshConfig.isEmpty ? "" : "-F \(shellQuoted(settings.sshConfig)) ")\(host) in Terminal and check it."
    }
    if text.contains("permission denied") || text.contains("too many authentication failures") {
        return "\(host) refused the login. Check that it accepts your SSH key, and that the key is in the SSH agent or Keychain."
    }
    return sshUnreachable(host)
}
func sshArguments(_ settings: SSHSettings, tunnel: (Int, Int)? = nil) -> [String] {
    var args = ["-T", "-S", "none", "-o", "ControlMaster=no", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
                "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "PermitLocalCommand=no", "-o", "ExitOnForwardFailure=yes"]
    if !settings.sshConfig.isEmpty { args += ["-F", settings.sshConfig] }
    if let (local, remote) = tunnel {
        args += ["-N", "-L", "127.0.0.1:\(local):127.0.0.1:\(remote)", "--", settings.host]
    } else { args += ["-o", "ClearAllForwardings=yes", "--", settings.host, settings.remoteCommand] }
    return args
}
func launchHTML(port: Int, token: String, route: String) throws -> String {
    let wire = try JSONSerialization.data(withJSONObject: ["type":"open", "nonce":String(repeating:"a",count:32), "token":token,"route":route])
    _ = try BridgeMessage.parse(wire)
    guard (1024...65535).contains(port) else { throw CompanionFailure.invalidPort }
    return "<!doctype html><meta charset=\"utf-8\"><meta name=\"referrer\" content=\"no-referrer\"><meta http-equiv=\"refresh\" content=\"0;url=http://127.0.0.1:\(port)/#/auth/\(token)\(route)\"><title>gh-gate</title><p>Opening the approval UI over SSH...</p>"
}
