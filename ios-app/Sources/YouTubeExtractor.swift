import Foundation

struct TrackInfo: Identifiable, Equatable, Codable {
    let id: String
    let title: String
    let channel: String
    let durationText: String
    let thumbnailURL: URL?
}

struct QueueItem: Identifiable, Equatable, Codable {
    let id: UUID
    let track: TrackInfo

    init(id: UUID = UUID(), track: TrackInfo) {
        self.id = id
        self.track = track
    }
}

struct ResolvedStream {
    let track: TrackInfo
    let audioURL: URL
    let userAgent: String
    let durationSeconds: Double
    let contentLength: Int64
}

enum YouTubeExtractorError: LocalizedError {
    case invalidQuery
    case unplayable(String)
    case noAudioStream

    var errorDescription: String? {
        switch self {
        case .invalidQuery:
            return "Invalid YouTube link or video ID."
        case .unplayable(let reason):
            return reason
        case .noAudioStream:
            return "No playable AAC/MP4 audio stream found."
        }
    }
}

final class YouTubeExtractor {
    static let shared = YouTubeExtractor()

    private let webUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"

    private struct ClientProfile {
        let name: String
        let version: String
        let clientIdNumber: String
        let deviceMake: String
        let deviceModel: String
        let osName: String
        let osVersion: String
        let userAgent: String
    }

    private let playerProfiles: [ClientProfile] = [
        ClientProfile(
            name: "IOS_PRODUCER",
            version: "0.147.945",
            clientIdNumber: "92",
            deviceMake: "Apple",
            deviceModel: "iPhone16,2",
            osName: "iPhone",
            osVersion: "18.3.2.22D82",
            userAgent: "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)"
        ),
        ClientProfile(
            name: "VISIONOS",
            version: "1.02",
            clientIdNumber: "101",
            deviceMake: "Apple",
            deviceModel: "RealityDevice17,1",
            osName: "visionOS",
            osVersion: "26.5.23O471",
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15"
        )
    ]

    func extractVideoId(from input: String) -> String? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.range(of: #"^[A-Za-z0-9_-]{11}$"#, options: .regularExpression) != nil {
            return trimmed
        }
        guard let url = URL(string: trimmed), let host = url.host?.lowercased() else {
            return nil
        }
        if host == "youtu.be" || host.hasSuffix(".youtu.be") {
            let candidate = url.pathComponents.dropFirst().first ?? ""
            if candidate.range(of: #"^[A-Za-z0-9_-]{11}$"#, options: .regularExpression) != nil {
                return candidate
            }
        }
        if host.contains("youtube.com") || host.contains("youtube-nocookie.com") {
            if let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
               let v = comps.queryItems?.first(where: { $0.name == "v" })?.value,
               v.range(of: #"^[A-Za-z0-9_-]{11}$"#, options: .regularExpression) != nil {
                return v
            }
            let parts = url.pathComponents
            for marker in ["shorts", "embed", "live"] {
                if let idx = parts.firstIndex(of: marker), idx + 1 < parts.count {
                    let candidate = parts[idx + 1]
                    if candidate.range(of: #"^[A-Za-z0-9_-]{11}$"#, options: .regularExpression) != nil {
                        return candidate
                    }
                }
            }
        }
        return nil
    }

    func search(query: String) async throws -> [TrackInfo] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw YouTubeExtractorError.invalidQuery }

        guard let url = URL(string: "https://www.youtube.com/youtubei/v1/search?prettyPrint=false") else {
            throw YouTubeExtractorError.invalidQuery
        }

        let payload: [String: Any] = [
            "context": [
                "client": [
                    "clientName": "WEB",
                    "clientVersion": "2.20241126.01.00",
                    "hl": "en",
                    "gl": "US"
                ]
            ],
            "query": trimmed
        ]

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(webUserAgent, forHTTPHeaderField: "User-Agent")
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, _) = try await URLSession.shared.data(for: request)
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let contents = root["contents"] as? [String: Any],
              let twoCol = contents["twoColumnSearchResultsRenderer"] as? [String: Any],
              let primary = twoCol["primaryContents"] as? [String: Any],
              let sectionList = primary["sectionListRenderer"] as? [String: Any],
              let sections = sectionList["contents"] as? [[String: Any]] else {
            return []
        }

        var results: [TrackInfo] = []
        for section in sections {
            guard let itemSection = section["itemSectionRenderer"] as? [String: Any],
                  let items = itemSection["contents"] as? [[String: Any]] else { continue }
            for item in items {
                guard let renderer = item["videoRenderer"] as? [String: Any],
                      let videoId = renderer["videoId"] as? String else { continue }

                let titleRuns = (renderer["title"] as? [String: Any])?["runs"] as? [[String: Any]]
                let title = (titleRuns?.first?["text"] as? String) ?? "YouTube Video"

                let ownerRuns = (renderer["ownerText"] as? [String: Any])?["runs"] as? [[String: Any]]
                let channel = (ownerRuns?.first?["text"] as? String) ?? "YouTube"

                let durText = ((renderer["lengthText"] as? [String: Any])?["simpleText"] as? String) ?? ""
                let thumb = URL(string: "https://i.ytimg.com/vi/\(videoId)/hqdefault.jpg")

                results.append(TrackInfo(
                    id: videoId,
                    title: title,
                    channel: channel,
                    durationText: durText,
                    thumbnailURL: thumb
                ))
            }
        }
        return Array(results.prefix(15))
    }

    func resolveStream(videoId: String) async throws -> ResolvedStream {
        var lastError: Error = YouTubeExtractorError.noAudioStream

        for profile in playerProfiles {
            do {
                return try await fetchPlayerStream(videoId: videoId, profile: profile)
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    private func fetchPlayerStream(videoId: String, profile: ClientProfile) async throws -> ResolvedStream {
        guard let url = URL(string: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false") else {
            throw YouTubeExtractorError.invalidQuery
        }

        let payload: [String: Any] = [
            "context": [
                "client": [
                    "clientName": profile.name,
                    "clientVersion": profile.version,
                    "deviceMake": profile.deviceMake,
                    "deviceModel": profile.deviceModel,
                    "osName": profile.osName,
                    "osVersion": profile.osVersion,
                    "hl": "en",
                    "gl": "US"
                ]
            ],
            "videoId": videoId,
            "contentCheckOk": true,
            "racyCheckOk": true
        ]

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(profile.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue(profile.clientIdNumber, forHTTPHeaderField: "X-YouTube-Client-Name")
        request.setValue(profile.version, forHTTPHeaderField: "X-YouTube-Client-Version")
        request.setValue("https://www.youtube.com", forHTTPHeaderField: "Origin")
        request.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, _) = try await URLSession.shared.data(for: request)
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw YouTubeExtractorError.noAudioStream
        }

        if let playability = root["playabilityStatus"] as? [String: Any],
           let status = playability["status"] as? String,
           status != "OK" {
            let reason = (playability["reason"] as? String) ?? "Video unavailable (\(status))"
            throw YouTubeExtractorError.unplayable(reason)
        }

        let videoDetails = root["videoDetails"] as? [String: Any]
        let title = (videoDetails?["title"] as? String) ?? "YouTube Audio"
        let channel = (videoDetails?["author"] as? String) ?? "YouTube"
        let lenStr = (videoDetails?["lengthSeconds"] as? String) ?? "0"
        let durationSeconds = Double(lenStr) ?? 0

        guard let streaming = root["streamingData"] as? [String: Any],
              let adaptive = streaming["adaptiveFormats"] as? [[String: Any]] else {
            throw YouTubeExtractorError.noAudioStream
        }

        // Prefer highest-bitrate audio/mp4 (AAC-LC) direct URL for native iOS playback
        let mp4Audios: [(url: URL, bitrate: Int, contentLength: Int64)] = adaptive.compactMap { fmt in
            guard let mime = fmt["mimeType"] as? String,
                  mime.lowercased().hasPrefix("audio/mp4"),
                  let urlStr = fmt["url"] as? String,
                  let streamURL = URL(string: urlStr) else {
                return nil
            }
            let bitrate = (fmt["averageBitrate"] as? Int) ?? (fmt["bitrate"] as? Int) ?? 0
            let clenStr = fmt["contentLength"] as? String
            let clen = clenStr.flatMap { Int64($0) } ?? (fmt["contentLength"] as? Int64) ?? 0
            return (streamURL, bitrate, clen)
        }.sorted { $0.bitrate > $1.bitrate }

        guard let best = mp4Audios.first else {
            throw YouTubeExtractorError.noAudioStream
        }

        let track = TrackInfo(
            id: videoId,
            title: title,
            channel: channel,
            durationText: Self.formatDuration(durationSeconds),
            thumbnailURL: URL(string: "https://i.ytimg.com/vi/\(videoId)/hqdefault.jpg")
        )

        return ResolvedStream(
            track: track,
            audioURL: best.url,
            userAgent: profile.userAgent,
            durationSeconds: durationSeconds,
            contentLength: best.contentLength
        )
    }

    static func formatDuration(_ seconds: Double) -> String {
        guard seconds.isFinite && seconds > 0 else { return "0:00" }
        let total = Int(seconds)
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        if h > 0 {
            return String(format: "%d:%02d:%02d", h, m, s)
        }
        return String(format: "%d:%02d", m, s)
    }
}
