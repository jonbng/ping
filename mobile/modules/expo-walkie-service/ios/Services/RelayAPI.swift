import Foundation
import Security

enum Keychain {
    static func read(_ key: String) -> Data? {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "dk.jonathanb.ping.ios", kSecAttrAccount as String: key,
            kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var result: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess else { return nil }
        return result as? Data
    }
    static func write(_ data: Data, key: String) throws {
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "dk.jonathanb.ping.ios", kSecAttrAccount as String: key]
        let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecItemNotFound {
            var item = query
            item[kSecValueData as String] = data
            item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            let added = SecItemAdd(item as CFDictionary, nil)
            guard added == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(added)) }
        } else if status != errSecSuccess {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
    }
    static func delete(_ key: String) {
        SecItemDelete([kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "dk.jonathanb.ping.ios", kSecAttrAccount as String: key] as CFDictionary)
    }
}

@MainActor final class RelayAPI {
    var address: RelayAddress
    var secret: String
    var identity: Identity?
    private let session: URLSession
    init(address: RelayAddress, secret: String) {
        self.address = address; self.secret = secret
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 20
        configuration.timeoutIntervalForResource = 60
        session = URLSession(configuration: configuration)
    }
    func request(_ path: String, method: String = "GET", query: [String: String] = [:],
                 body: Data? = nil, contentType: String = "application/json") -> URLRequest {
        var req = URLRequest(url: address.url(path, query: query))
        req.httpMethod = method
        req.setValue(secret, forHTTPHeaderField: "x-ping-secret")
        if let identity { req.setValue("Bearer \(identity.token)", forHTTPHeaderField: "Authorization") }
        if let body { req.httpBody = body; req.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        return req
    }
    func data(_ path: String, method: String = "GET", query: [String: String] = [:],
              body: Data? = nil, contentType: String = "application/json") async throws -> Data {
        guard !secret.isEmpty else { throw PingFailure.missingSecret }
        let (data, response) = try await session.data(for: request(path, method: method, query: query, body: body, contentType: contentType))
        guard let http = response as? HTTPURLResponse else { throw PingFailure.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            let error = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            throw PingFailure.server(http.statusCode, error?["error"] as? String ?? "unknown")
        }
        return data
    }
    func get<T: Decodable>(_ path: String, query: [String: String] = [:]) async throws -> T {
        try JSONDecoder().decode(T.self, from: await data(path, query: query))
    }
    func post(_ path: String, _ body: [String: Any]) async throws {
        _ = try await data(path, method: "POST", body: JSONSerialization.data(withJSONObject: body))
    }
    func profile(_ profile: Profile, create: Bool) async throws -> Data {
        try await data(create ? "/users" : "/me", method: create ? "POST" : "PATCH", body: JSONEncoder().encode(profile))
    }
    func socket(_ path: String) -> URLSessionWebSocketTask {
        var query = ["secret": secret]
        if let identity { query["token"] = identity.token; query["deviceId"] = identity.id }
        let task = session.webSocketTask(with: address.url(path, query: query, socket: true))
        task.maximumMessageSize = 2 * 1024 * 1024
        task.resume()
        return task
    }
}

/// A separate ordered reader and heartbeat per connection; cancellation also cancels the underlying socket.
@MainActor final class RelayLink {
    private var task: Task<Void, Never>?
    private var socket: URLSessionWebSocketTask?
    private var heartbeat: Task<Void, Never>?
    private var generation = UUID()
    private(set) var connected = false
    var onConnection: ((Bool) -> Void)?
    var onAuthFailure: (() -> Void)?

    func start(api: RelayAPI, path: String, onJSON: @escaping ([String: Any]) -> Void) {
        stop()
        let generation = self.generation
        task = Task { [weak self] in
            var delay: UInt64 = 1
            while !Task.isCancelled {
                guard let self, self.generation == generation else { return }
                let socket = api.socket(path)
                self.socket = socket
                do {
                    // A ping completes only after the handshake. /events doesn't accept app-level JSON.
                    try await socket.ping()
                    guard !Task.isCancelled, self.generation == generation else { return }
                    self.connected = true; self.onConnection?(true); delay = 1
                    if path == "/ctl" { try await self.send(["type": "here", "on": true]) }
                    self.heartbeat = Task {
                        while !Task.isCancelled {
                            do {
                                try await Task.sleep(nanoseconds: 3_000_000_000)
                                if path == "/ctl" {
                                    let data = try JSONSerialization.data(withJSONObject: ["type": "ping", "t": Date().timeIntervalSince1970 * 1000])
                                    try await socket.send(.string(String(decoding: data, as: UTF8.self)))
                                } else { try await socket.ping() }
                            } catch { socket.cancel(with: .goingAway, reason: nil); return }
                        }
                    }
                    while !Task.isCancelled {
                        let message = try await socket.receive()
                        guard self.generation == generation else { return }
                        if case let .string(text) = message,
                           let object = try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any] {
                            onJSON(object)
                        }
                    }
                } catch {
                    guard !Task.isCancelled, self.generation == generation else { return }
                    self.connected = false; self.onConnection?(false)
                    self.heartbeat?.cancel()
                    if socket.closeCode.rawValue == 4401 {
                        self.onAuthFailure?(); return
                    }
                }
                socket.cancel(with: .goingAway, reason: nil)
                do { try await Task.sleep(nanoseconds: delay * 1_000_000_000) } catch { return }
                delay = min(delay * 2, 30)
            }
        }
    }
    func send(_ object: [String: Any]) async throws {
        guard let socket, connected else { throw PingFailure.disconnected }
        let data = try JSONSerialization.data(withJSONObject: object)
        try await socket.send(.string(String(decoding: data, as: UTF8.self)))
    }
    func stop() {
        generation = UUID()
        task?.cancel(); task = nil
        heartbeat?.cancel(); heartbeat = nil
        socket?.cancel(with: .goingAway, reason: nil); socket = nil
        connected = false
    }
}

extension URLSessionWebSocketTask {
    func ping() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            sendPing { error in
                if let error { continuation.resume(throwing: error) }
                else { continuation.resume() }
            }
        }
    }
}
