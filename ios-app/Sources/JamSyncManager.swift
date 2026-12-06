import Foundation
import Combine

struct JamSyncState: Codable, Equatable {
    let hostId: String
    let seq: Int
    let videoId: String?
    let title: String?
    let channel: String?
    let durationText: String?
    let thumbnailURL: String?
    let queue: [QueueItem]
    let currentQueueIndex: Int?
    let isPlaying: Bool
    let position: Double
    let sentAtMs: Int64
    let speed: Double
    let pitch: Double
    let ended: Bool?
}

struct JamGuestAction: Codable {
    let guestId: String
    let action: String // "enqueue"
    let track: TrackInfo?
}

struct JamPing: Codable {
    let guestId: String
    let t0Ms: Int64
}

struct JamPong: Codable {
    let guestId: String
    let t0Ms: Int64
    let hostNowMs: Int64
}

enum JamRole: Equatable {
    case none
    case host
    case guest
}

@MainActor
final class JamSyncManager: ObservableObject {
    @Published var role: JamRole = .none
    @Published var roomCode: String = ""
    @Published var connectionStatus: String = "Offline"
    @Published var clockOffsetMs: Double = 0

    var onRemoteState: ((JamSyncState) -> Void)?
    var onGuestEnqueue: ((TrackInfo) -> Void)?
    var onHostEnded: (() -> Void)?

    let clientId: String = "ios-\(UUID().uuidString.prefix(8))"

    private let brokerURLs = [
        "wss://broker.hivemq.com:8884/mqtt",
        "wss://test.mosquitto.org:8081/mqtt",
        "wss://broker.emqx.io:8884/mqtt"
    ]
    private var brokerIndex = 0
    private var webSocketTask: URLSessionWebSocketTask?
    private var urlSession: URLSession?
    private var incomingBuffer = Data()
    private var keepAliveTimer: Timer?
    private var pingTimer: Timer?
    private var connectTimeoutTask: Task<Void, Never>?
    private var packetIdCounter: UInt16 = 1
    private var isConnected = false
    private var shouldStayConnected = false
    private var pendingPublishState: JamSyncState?

    private var topicPrefix: String { "yt-audio-jam/v1/rooms/\(roomCode)" }
    private var stateTopic: String { "\(topicPrefix)/state" }
    private var guestTopic: String { "\(topicPrefix)/guest" }
    private var pingTopic: String { "\(topicPrefix)/ping" }
    private var pongTopic: String { "\(topicPrefix)/pong/\(clientId)" }

    static func generateRoomCode() -> String {
        let chars = Array("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")
        return String((0..<6).compactMap { _ in chars.randomElement() })
    }

    static func nowMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000.0)
    }

    func startHosting(initialCode: String? = nil) {
        disconnect(clearRetained: false)
        let code = (initialCode ?? Self.generateRoomCode()).uppercased()
        roomCode = code
        role = .host
        clockOffsetMs = 0
        shouldStayConnected = true
        brokerIndex = 0
        connectCurrentBroker()
    }

    func joinRoom(code: String) {
        let cleaned = code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard !cleaned.isEmpty else { return }
        disconnect(clearRetained: false)
        roomCode = cleaned
        role = .guest
        clockOffsetMs = 0
        shouldStayConnected = true
        brokerIndex = 0
        connectCurrentBroker()
    }

    func leaveOrEnd() {
        let wasHost = (role == .host)
        disconnect(clearRetained: wasHost)
        role = .none
        roomCode = ""
        connectionStatus = "Offline"
        clockOffsetMs = 0
    }

    func publishState(_ state: JamSyncState) {
        guard role == .host else { return }
        guard isConnected else {
            pendingPublishState = state
            return
        }
        pendingPublishState = nil
        guard let json = try? JSONEncoder().encode(state) else { return }
        sendPacket(buildPublish(topic: stateTopic, payload: json, retain: true))
    }

    func sendGuestEnqueue(_ track: TrackInfo) {
        guard role == .guest, isConnected else { return }
        let msg = JamGuestAction(guestId: clientId, action: "enqueue", track: track)
        guard let json = try? JSONEncoder().encode(msg) else { return }
        sendPacket(buildPublish(topic: guestTopic, payload: json, retain: false))
    }

    private func disconnect(clearRetained: Bool) {
        shouldStayConnected = false
        if clearRetained, isConnected, !roomCode.isEmpty {
            let endedState = JamSyncState(
                hostId: clientId,
                seq: 999999,
                videoId: nil,
                title: nil,
                channel: nil,
                durationText: nil,
                thumbnailURL: nil,
                queue: [],
                currentQueueIndex: nil,
                isPlaying: false,
                position: 0,
                sentAtMs: Self.nowMs(),
                speed: 1.0,
                pitch: 1.0,
                ended: true
            )
            if let data = try? JSONEncoder().encode(endedState) {
                sendPacket(buildPublish(topic: stateTopic, payload: data, retain: true))
            }
            sendPacket(Data([0xE0, 0x00])) // DISCONNECT
        }
        isConnected = false
        keepAliveTimer?.invalidate()
        keepAliveTimer = nil
        pingTimer?.invalidate()
        pingTimer = nil
        connectTimeoutTask?.cancel()
        connectTimeoutTask = nil
        webSocketTask?.cancel(with: .normalClosure, reason: nil)
        webSocketTask = nil
        urlSession?.invalidateAndCancel()
        urlSession = nil
        incomingBuffer.removeAll()
    }

    private func connectCurrentBroker() {
        guard shouldStayConnected else { return }
        let urlString = brokerURLs[brokerIndex % brokerURLs.count]
        guard let url = URL(string: urlString) else { return }

        connectionStatus = "Connecting..."
        isConnected = false
        incomingBuffer.removeAll()

        let session = URLSession(configuration: .default)
        urlSession = session
        let task = session.webSocketTask(with: url, protocols: ["mqtt"])
        webSocketTask = task
        task.resume()

        sendPacket(buildConnect(clientId: clientId))
        receiveLoop(for: task)

        connectTimeoutTask?.cancel()
        connectTimeoutTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            guard let self, self.webSocketTask === task, !self.isConnected, self.shouldStayConnected else { return }
            task.cancel(with: .goingAway, reason: nil)
            self.handleConnectionLost()
        }
    }

    private func receiveLoop(for task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            Task { @MainActor in
                guard let self, self.webSocketTask === task, self.shouldStayConnected else { return }
                switch result {
                case .success(let message):
                    switch message {
                    case .data(let data):
                        self.handleIncomingBytes(data)
                    case .string(let text):
                        if let data = text.data(using: .utf8) {
                            self.handleIncomingBytes(data)
                        }
                    @unknown default:
                        break
                    }
                    self.receiveLoop(for: task)
                case .failure:
                    self.handleConnectionLost()
                }
            }
        }
    }

    private func handleConnectionLost() {
        guard shouldStayConnected else { return }
        isConnected = false
        keepAliveTimer?.invalidate()
        keepAliveTimer = nil
        pingTimer?.invalidate()
        pingTimer = nil
        connectTimeoutTask?.cancel()
        connectTimeoutTask = nil
        connectionStatus = "Reconnecting..."
        brokerIndex += 1
        Task {
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            if self.shouldStayConnected {
                self.connectCurrentBroker()
            }
        }
    }

    private func handleIncomingBytes(_ data: Data) {
        incomingBuffer.append(data)
        while let (packetType, payload, consumed) = decodeNextPacket(from: incomingBuffer) {
            incomingBuffer.removeFirst(consumed)
            processPacket(type: packetType, payload: payload)
        }
    }

    private func processPacket(type: UInt8, payload: Data) {
        switch type {
        case 2: // CONNACK
            guard payload.count >= 2, payload[1] == 0 else {
                handleConnectionLost()
                return
            }
            connectTimeoutTask?.cancel()
            connectTimeoutTask = nil
            isConnected = true
            connectionStatus = role == .host ? "Hosting \(roomCode)" : "Synced to \(roomCode)"

            if role == .host {
                sendPacket(buildSubscribe(topics: [guestTopic, pingTopic]))
                if let pending = pendingPublishState {
                    pendingPublishState = nil
                    publishState(pending)
                }
            } else if role == .guest {
                sendPacket(buildSubscribe(topics: [stateTopic, pongTopic]))
                sendClockPing()
                pingTimer = Timer.scheduledTimer(withTimeInterval: 10.0, repeats: true) { [weak self] _ in
                    Task { @MainActor in self?.sendClockPing() }
                }
            }

            keepAliveTimer = Timer.scheduledTimer(withTimeInterval: 20.0, repeats: true) { [weak self] _ in
                Task { @MainActor in
                    self?.sendPacket(Data([0xC0, 0x00])) // PINGREQ
                }
            }

        case 3: // PUBLISH
            guard payload.count >= 2 else { return }
            let topicLen = Int(payload[0]) << 8 | Int(payload[1])
            let bodyStart = 2 + topicLen
            guard payload.count >= bodyStart else { return }
            let topicData = payload.subdata(in: 2..<bodyStart)
            let body = payload.subdata(in: bodyStart..<payload.count)
            guard let topic = String(data: topicData, encoding: .utf8) else { return }
            handlePublish(topic: topic, body: body)

        default:
            break
        }
    }

    private func handlePublish(topic: String, body: Data) {
        guard !body.isEmpty else { return }

        if topic == stateTopic && role == .guest {
            if let state = try? JSONDecoder().decode(JamSyncState.self, from: body) {
                if state.ended == true {
                    connectionStatus = "Host ended Jam"
                    onHostEnded?()
                    leaveOrEnd()
                } else {
                    onRemoteState?(state)
                }
            }
        } else if topic == guestTopic && role == .host {
            if let action = try? JSONDecoder().decode(JamGuestAction.self, from: body),
               action.action == "enqueue",
               let track = action.track {
                onGuestEnqueue?(track)
            }
        } else if topic == pingTopic && role == .host {
            if let ping = try? JSONDecoder().decode(JamPing.self, from: body) {
                let pong = JamPong(guestId: ping.guestId, t0Ms: ping.t0Ms, hostNowMs: Self.nowMs())
                if let json = try? JSONEncoder().encode(pong) {
                    let targetPong = "\(topicPrefix)/pong/\(ping.guestId)"
                    sendPacket(buildPublish(topic: targetPong, payload: json, retain: false))
                }
            }
        } else if topic == pongTopic && role == .guest {
            if let pong = try? JSONDecoder().decode(JamPong.self, from: body), pong.guestId == clientId {
                let t1 = Self.nowMs()
                let rtt = Double(max(0, t1 - pong.t0Ms))
                let estimatedHostNow = Double(pong.hostNowMs) + (rtt * 0.5)
                let newOffset = estimatedHostNow - Double(t1)
                if abs(clockOffsetMs) < 1 {
                    clockOffsetMs = newOffset
                } else {
                    clockOffsetMs = clockOffsetMs * 0.6 + newOffset * 0.4
                }
            }
        }
    }

    private func sendClockPing() {
        guard role == .guest, isConnected else { return }
        let ping = JamPing(guestId: clientId, t0Ms: Self.nowMs())
        if let json = try? JSONEncoder().encode(ping) {
            sendPacket(buildPublish(topic: pingTopic, payload: json, retain: false))
        }
    }

    private func sendPacket(_ data: Data) {
        webSocketTask?.send(.data(data)) { _ in }
    }

    // MARK: - MQTT 3.1.1 Packet Framing

    private func encodeUTF8(_ str: String) -> Data {
        let bytes = Data(str.utf8)
        var out = Data()
        out.append(UInt8((bytes.count >> 8) & 0xFF))
        out.append(UInt8(bytes.count & 0xFF))
        out.append(bytes)
        return out
    }

    private func encodeVarLen(_ length: Int) -> Data {
        var x = length
        var out = Data()
        repeat {
            var digit = UInt8(x % 128)
            x /= 128
            if x > 0 { digit |= 0x80 }
            out.append(digit)
        } while x > 0
        return out
    }

    private func buildConnect(clientId: String) -> Data {
        var vh = Data()
        vh.append(encodeUTF8("MQTT"))
        vh.append(0x04) // Protocol Level 4 (MQTT 3.1.1)
        vh.append(0x02) // Clean Session = 1
        vh.append(0x00)
        vh.append(30)   // KeepAlive = 30s
        let payload = encodeUTF8(clientId)
        var pkt = Data([0x10])
        pkt.append(encodeVarLen(vh.count + payload.count))
        pkt.append(vh)
        pkt.append(payload)
        return pkt
    }

    private func buildSubscribe(topics: [String]) -> Data {
        packetIdCounter &+= 1
        if packetIdCounter == 0 { packetIdCounter = 1 }
        var vh = Data([UInt8((packetIdCounter >> 8) & 0xFF), UInt8(packetIdCounter & 0xFF)])
        var payload = Data()
        for t in topics {
            payload.append(encodeUTF8(t))
            payload.append(0x00) // QoS 0
        }
        var pkt = Data([0x82])
        pkt.append(encodeVarLen(vh.count + payload.count))
        pkt.append(vh)
        pkt.append(payload)
        return pkt
    }

    private func buildPublish(topic: String, payload: Data, retain: Bool) -> Data {
        let vh = encodeUTF8(topic)
        let header: UInt8 = retain ? 0x31 : 0x30
        var pkt = Data([header])
        pkt.append(encodeVarLen(vh.count + payload.count))
        pkt.append(vh)
        pkt.append(payload)
        return pkt
    }

    private func decodeNextPacket(from buf: Data) -> (UInt8, Data, Int)? {
        guard buf.count >= 2 else { return nil }
        let type = (buf[buf.startIndex] >> 4) & 0x0F
        var multiplier = 1
        var value = 0
        var idx = 1
        while true {
            guard idx < buf.count else { return nil }
            let encoded = buf[buf.startIndex + idx]
            value += Int(encoded & 0x7F) * multiplier
            idx += 1
            if (encoded & 0x80) == 0 { break }
            multiplier *= 128
            if multiplier > 128 * 128 * 128 { return nil }
        }
        let total = idx + value
        guard buf.count >= total else { return nil }
        let payload = buf.subdata(in: (buf.startIndex + idx)..<(buf.startIndex + total))
        return (type, payload, total)
    }
}
