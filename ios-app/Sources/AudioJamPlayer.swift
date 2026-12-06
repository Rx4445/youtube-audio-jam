import Foundation
import Combine
import CoreMedia
import AVFoundation
import MediaPlayer
import UIKit

@MainActor
final class AudioJamPlayer: ObservableObject {
    @Published var currentTrack: TrackInfo?
    @Published var isPlaying: Bool = false
    @Published var isLoading: Bool = false
    @Published var currentTime: Double = 0
    @Published var duration: Double = 0
    @Published var speed: Double = 1.0 {
        didSet {
            UserDefaults.standard.set(speed, forKey: "ytJamSpeed")
            if linkSpeedAndPitch && abs(pitch - speed) > 0.0001 {
                pitch = speed
            } else {
                applySpeedAndPitch()
            }
        }
    }
    @Published var pitch: Double = 1.0 {
        didSet {
            UserDefaults.standard.set(pitch, forKey: "ytJamPitch")
            if linkSpeedAndPitch && abs(speed - pitch) > 0.0001 {
                speed = pitch
            } else {
                applySpeedAndPitch()
            }
        }
    }
    @Published var linkSpeedAndPitch: Bool = false {
        didSet {
            UserDefaults.standard.set(linkSpeedAndPitch, forKey: "ytJamLinkV2")
            if linkSpeedAndPitch {
                pitch = speed
            }
        }
    }
    @Published var engineModeLabel: String = "Native Speed"
    @Published var statusText: String = "Ready"
    @Published var queue: [QueueItem] = []
    @Published var currentQueueIndex: Int? = nil

    let jam = JamSyncManager()

    var hasNext: Bool {
        guard let idx = currentQueueIndex else { return false }
        return idx + 1 < queue.count
    }

    var hasPrevious: Bool {
        guard let idx = currentQueueIndex else { return false }
        return idx > 0
    }

    // Mode A: Streaming AVPlayer (only for very long >20m mixes when independent pitch is not active)
    private var avPlayer: AVPlayer?
    private var avTimeObserver: Any?
    private var avEndObserver: Any?
    private var avStatusObserver: NSKeyValueObservation?

    // Mode B: Unified AVAudioEngine (AVAudioPlayerNode -> AVAudioUnitVarispeed -> AVAudioUnitTimePitch)
    private var audioEngine: AVAudioEngine?
    private var playerNode: AVAudioPlayerNode?
    private var varispeedUnit: AVAudioUnitVarispeed?
    private var timePitchUnit: AVAudioUnitTimePitch?
    private var audioFile: AVAudioFile?
    private var engineTimer: Timer?
    private var engineStartSample: AVAudioFramePosition = 0
    private var engineSampleRate: Double = 48000
    private var enginePaused: Bool = true
    private var engineUsingFileId: String?
    private var localCachedURL: URL?

    private var resolvedStream: ResolvedStream?
    private var artworkImage: UIImage?
    private var isSwitchingBackend = false
    private var segmentToken: Int = 0
    private var loadToken: Int = 0

    private var jamSeq: Int = 0
    private var lastSyncHostId: String = ""
    private var lastSyncSeq: Int = -1
    private var latestRemoteState: JamSyncState?
    private var isApplyingRemoteSync = false
    private var hostHeartbeatTimer: Timer?
    private var sliderPublishWorkItem: DispatchWorkItem?
    private var jamForwardCancellable: AnyCancellable?

    private let longTrackThresholdSeconds: Double = 20 * 60

    init() {
        UserDefaults.standard.removeObject(forKey: "ytJamLinked")
        let savedLinked = UserDefaults.standard.object(forKey: "ytJamLinkV2") != nil
            ? UserDefaults.standard.bool(forKey: "ytJamLinkV2")
            : false
        let savedSpeed = UserDefaults.standard.double(forKey: "ytJamSpeed")
        let savedPitch = UserDefaults.standard.double(forKey: "ytJamPitch")
        linkSpeedAndPitch = savedLinked
        if savedSpeed >= 0.5 && savedSpeed <= 2.0 { speed = savedSpeed }
        if !savedLinked && savedPitch >= 0.5 && savedPitch <= 2.0 { pitch = savedPitch }

        loadSavedQueue()
        configureAudioSession()
        configureRemoteCommands()
        observeAudioNotifications()
        configureJamBindings()
    }

    private func configureJamBindings() {
        jamForwardCancellable = jam.objectWillChange.sink { [weak self] _ in
            self?.objectWillChange.send()
        }
        jam.onRemoteState = { [weak self] state in
            self?.applyRemoteSyncState(state)
        }
        jam.onGuestEnqueue = { [weak self] track in
            self?.enqueue(track)
        }
        jam.onHostEnded = { [weak self] in
            self?.statusText = "Host ended the Jam"
        }
    }

    private func configureAudioSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
        } catch {
            statusText = "AudioSession error: \(error.localizedDescription)"
        }
    }

    private func observeAudioNotifications() {
        NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: nil,
            queue: .main
        ) { [weak self] notif in
            guard let self,
                  let info = notif.userInfo,
                  let typeVal = info[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: typeVal) else { return }
            Task { @MainActor in
                if type == .began {
                    self.pause()
                } else if type == .ended,
                          let optVal = info[AVAudioSessionInterruptionOptionKey] as? UInt,
                          AVAudioSession.InterruptionOptions(rawValue: optVal).contains(.shouldResume) {
                    self.play()
                }
            }
        }
    }

    private func configureRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = true
        center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.play() }
            return .success
        }
        center.pauseCommand.isEnabled = true
        center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.pause() }
            return .success
        }
        center.togglePlayPauseCommand.isEnabled = true
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.togglePlayPause() }
            return .success
        }
        center.skipForwardCommand.isEnabled = true
        center.skipForwardCommand.preferredIntervals = [15]
        center.skipForwardCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.seek(by: 15) }
            return .success
        }
        center.skipBackwardCommand.isEnabled = true
        center.skipBackwardCommand.preferredIntervals = [15]
        center.skipBackwardCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.seek(by: -15) }
            return .success
        }
        center.changePlaybackPositionCommand.isEnabled = true
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let posEvent = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            Task { @MainActor in self?.seek(to: posEvent.positionTime) }
            return .success
        }
        center.nextTrackCommand.isEnabled = hasNext
        center.nextTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.nextTrack() }
            return .success
        }
        center.previousTrackCommand.isEnabled = hasPrevious
        center.previousTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.previousTrack() }
            return .success
        }
    }

    // MARK: - Queue Management

    private func saveQueue() {
        if let encoded = try? JSONEncoder().encode(queue) {
            UserDefaults.standard.set(encoded, forKey: "ytJamQueue")
        }
        if let idx = currentQueueIndex {
            UserDefaults.standard.set(idx, forKey: "ytJamQueueIdx")
        } else {
            UserDefaults.standard.removeObject(forKey: "ytJamQueueIdx")
        }
    }

    private func loadSavedQueue() {
        if let data = UserDefaults.standard.data(forKey: "ytJamQueue"),
           let decoded = try? JSONDecoder().decode([QueueItem].self, from: data) {
            queue = decoded
            if UserDefaults.standard.object(forKey: "ytJamQueueIdx") != nil {
                let idx = UserDefaults.standard.integer(forKey: "ytJamQueueIdx")
                if queue.indices.contains(idx) {
                    currentQueueIndex = idx
                }
            }
        }
    }

    func enqueue(_ track: TrackInfo) {
        if jam.role == .guest {
            jam.sendGuestEnqueue(track)
            statusText = "Sent to Jam queue"
            return
        }
        queue.append(QueueItem(track: track))
        saveQueue()
        updateRemoteCommandAvailability()
        if currentTrack == nil {
            let targetIdx = queue.count - 1
            Task { await playQueueItem(at: targetIdx) }
        } else {
            statusText = "Added to queue (\(queue.count))"
            broadcastHostState(immediate: true)
        }
    }

    func enqueueVideoId(_ videoId: String) async {
        do {
            let resolved = try await YouTubeExtractor.shared.resolveStream(videoId: videoId)
            enqueue(resolved.track)
        } catch {
            statusText = error.localizedDescription
        }
    }

    func playNow(_ track: TrackInfo) {
        if jam.role == .guest {
            jam.sendGuestEnqueue(track)
            statusText = "Requested in Jam queue"
            return
        }
        if let idx = currentQueueIndex, queue.indices.contains(idx) {
            let insertIdx = idx + 1
            queue.insert(QueueItem(track: track), at: insertIdx)
            saveQueue()
            Task { await playQueueItem(at: insertIdx) }
        } else {
            queue.append(QueueItem(track: track))
            let targetIdx = queue.count - 1
            saveQueue()
            Task { await playQueueItem(at: targetIdx) }
        }
    }

    func playQueueItem(at index: Int) async {
        guard queue.indices.contains(index) else { return }
        currentQueueIndex = index
        saveQueue()
        updateRemoteCommandAvailability()
        await load(videoId: queue[index].track.id)
    }

    func nextTrack() {
        guard let idx = currentQueueIndex, idx + 1 < queue.count else { return }
        Task { await playQueueItem(at: idx + 1) }
    }

    func previousTrack() {
        if currentTime > 3.0 {
            seek(to: 0)
            return
        }
        guard let idx = currentQueueIndex, idx > 0 else {
            seek(to: 0)
            return
        }
        Task { await playQueueItem(at: idx - 1) }
    }

    func removeFromQueue(at index: Int) {
        guard queue.indices.contains(index) else { return }
        queue.remove(at: index)
        if let active = currentQueueIndex {
            if active == index {
                currentQueueIndex = nil
            } else if index < active {
                currentQueueIndex = active - 1
            }
        }
        saveQueue()
        updateRemoteCommandAvailability()
        broadcastHostState(immediate: true)
    }

    func moveQueueItem(at index: Int, offset: Int) {
        let target = index + offset
        guard queue.indices.contains(index), queue.indices.contains(target), index != target else { return }
        queue.swapAt(index, target)
        if let active = currentQueueIndex {
            if active == index {
                currentQueueIndex = target
            } else if active == target {
                currentQueueIndex = index
            }
        }
        saveQueue()
        updateRemoteCommandAvailability()
        broadcastHostState(immediate: true)
    }

    func clearQueue() {
        queue.removeAll()
        currentQueueIndex = nil
        saveQueue()
        updateRemoteCommandAvailability()
        broadcastHostState(immediate: true)
    }

    // MARK: - Jam Sync Coordination

    func startHostingJam() {
        lastSyncHostId = ""
        lastSyncSeq = -1
        jam.startHosting()
        hostHeartbeatTimer?.invalidate()
        hostHeartbeatTimer = Timer.scheduledTimer(withTimeInterval: 4.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.jam.role == .host, self.isPlaying else { return }
                self.broadcastHostState(immediate: true)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
            self?.broadcastHostState(immediate: true)
        }
    }

    func joinJam(code: String) {
        hostHeartbeatTimer?.invalidate()
        hostHeartbeatTimer = nil
        lastSyncHostId = ""
        lastSyncSeq = -1
        latestRemoteState = nil
        jam.joinRoom(code: code)
    }

    func leaveOrEndJam() {
        hostHeartbeatTimer?.invalidate()
        hostHeartbeatTimer = nil
        sliderPublishWorkItem?.cancel()
        sliderPublishWorkItem = nil
        lastSyncHostId = ""
        lastSyncSeq = -1
        latestRemoteState = nil
        jam.leaveOrEnd()
    }

    private func broadcastHostState(immediate: Bool) {
        guard jam.role == .host, !isApplyingRemoteSync else { return }
        sliderPublishWorkItem?.cancel()

        let sendBlock = { [weak self] in
            guard let self, self.jam.role == .host else { return }
            self.jamSeq &+= 1
            let state = JamSyncState(
                hostId: self.jam.clientId,
                seq: self.jamSeq,
                videoId: self.currentTrack?.id,
                title: self.currentTrack?.title,
                channel: self.currentTrack?.channel,
                durationText: self.currentTrack?.durationText,
                thumbnailURL: self.currentTrack?.thumbnailURL?.absoluteString,
                queue: self.queue,
                currentQueueIndex: self.currentQueueIndex,
                isPlaying: self.isPlaying,
                position: self.currentTime,
                sentAtMs: JamSyncManager.nowMs(),
                speed: self.speed,
                pitch: self.pitch,
                ended: false
            )
            self.jam.publishState(state)
        }

        if immediate {
            sendBlock()
        } else {
            let item = DispatchWorkItem(block: sendBlock)
            sliderPublishWorkItem = item
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.12, execute: item)
        }
    }

    private func computeTargetPosition(for state: JamSyncState) -> Double {
        let hostNowMs = Double(JamSyncManager.nowMs()) + jam.clockOffsetMs
        let elapsedSec = state.isPlaying ? max(0, (hostNowMs - Double(state.sentAtMs)) / 1000.0) * state.speed : 0
        return max(0, state.position + elapsedSec)
    }

    private func applyRemoteSyncState(_ state: JamSyncState) {
        guard jam.role == .guest else { return }
        if state.hostId != lastSyncHostId {
            lastSyncHostId = state.hostId
            lastSyncSeq = -1
        }
        guard state.seq > lastSyncSeq else { return }
        lastSyncSeq = state.seq
        latestRemoteState = state

        isApplyingRemoteSync = true
        defer { isApplyingRemoteSync = false }

        if abs(speed - state.speed) > 0.004 {
            speed = state.speed
        }
        if abs(pitch - state.pitch) > 0.004 {
            pitch = state.pitch
        }
        if queue != state.queue {
            queue = state.queue
            saveQueue()
        }
        if currentQueueIndex != state.currentQueueIndex {
            currentQueueIndex = state.currentQueueIndex
            saveQueue()
        }

        guard let targetVideoId = state.videoId, !targetVideoId.isEmpty else {
            if isPlaying { pause() }
            return
        }

        if currentTrack?.id != targetVideoId {
            Task {
                await self.load(videoId: targetVideoId, followSync: true)
            }
            return
        }

        if isLoading { return }

        let targetPos = computeTargetPosition(for: state)
        if state.isPlaying && !isPlaying {
            play()
        } else if !state.isPlaying && isPlaying {
            pause()
        }

        if abs(currentTime - targetPos) > 0.45 {
            seek(to: targetPos)
        }
    }

    private func updateRemoteCommandAvailability() {
        let center = MPRemoteCommandCenter.shared()
        center.nextTrackCommand.isEnabled = hasNext
        center.previousTrackCommand.isEnabled = currentTrack != nil
    }

    private func handleTrackEnded() {
        if jam.role == .guest {
            isPlaying = false
            enginePaused = true
            statusText = "Waiting for Jam host..."
            updateNowPlayingInfo()
            return
        }
        if let idx = currentQueueIndex, idx + 1 < queue.count {
            Task { await playQueueItem(at: idx + 1) }
        } else {
            isPlaying = false
            enginePaused = true
            statusText = "Ended"
            updateNowPlayingInfo()
            broadcastHostState(immediate: true)
        }
    }

    private func beginBgTask() -> UIBackgroundTaskIdentifier {
        var bgTask: UIBackgroundTaskIdentifier = .invalid
        bgTask = UIApplication.shared.beginBackgroundTask(withName: "YTAudioJamNextTrack") {
            if bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(bgTask)
                bgTask = .invalid
            }
        }
        return bgTask
    }

    private var needsIndependentPitchEngine: Bool {
        abs(pitch - 1.0) >= 0.005 && abs(pitch - speed) >= 0.005
    }

    func load(videoId: String, followSync: Bool = false) async {
        let bgTask = beginBgTask()
        defer {
            if bgTask != .invalid {
                UIApplication.shared.endBackgroundTask(bgTask)
            }
        }
        loadToken &+= 1
        let activeLoad = loadToken
        isLoading = true
        statusText = "Resolving audio..."
        stopAllBackends()
        localCachedURL = nil
        engineUsingFileId = nil
        artworkImage = nil
        currentTime = 0

        do {
            let resolved = try await YouTubeExtractor.shared.resolveStream(videoId: videoId)
            guard loadToken == activeLoad else { return }
            resolvedStream = resolved
            currentTrack = resolved.track
            duration = resolved.durationSeconds
            fetchArtwork(url: resolved.track.thumbnailURL)

            let isVeryLong = resolved.durationSeconds > longTrackThresholdSeconds
            if !isVeryLong || needsIndependentPitchEngine {
                _ = try await ensureCachedAudioFile(resolved: resolved)
                guard loadToken == activeLoad else { return }
                let initialPos: Double
                let shouldPlay: Bool
                if followSync, let latest = latestRemoteState, latest.videoId == videoId {
                    initialPos = min(resolved.durationSeconds, computeTargetPosition(for: latest))
                    shouldPlay = latest.isPlaying
                } else {
                    initialPos = 0
                    shouldPlay = true
                }
                try await startEngineBackend(resolved: resolved, startAt: initialPos, autoPlay: shouldPlay)
            } else {
                let initialPos: Double
                let shouldPlay: Bool
                if followSync, let latest = latestRemoteState, latest.videoId == videoId {
                    initialPos = min(resolved.durationSeconds, computeTargetPosition(for: latest))
                    shouldPlay = latest.isPlaying
                } else {
                    initialPos = 0
                    shouldPlay = true
                }
                startAVPlayerBackend(resolved: resolved, startAt: initialPos, autoPlay: shouldPlay)
            }
            guard loadToken == activeLoad else { return }
            isLoading = false
            if !followSync {
                broadcastHostState(immediate: true)
            }
        } catch {
            guard loadToken == activeLoad else { return }
            isLoading = false
            isPlaying = false
            statusText = error.localizedDescription
        }
    }

    private func fetchArtwork(url: URL?) {
        guard let url else { return }
        Task {
            do {
                let (data, _) = try await URLSession.shared.data(from: url)
                if let img = UIImage(data: data) {
                    self.artworkImage = img
                    self.updateNowPlayingInfo()
                }
            } catch {}
        }
    }

    // MARK: - Mode A: Streaming AVPlayer (Long >20m mixes when independent pitch is not active)

    private func startAVPlayerBackend(resolved: ResolvedStream, startAt: Double, autoPlay: Bool) {
        stopAVPlayer()
        stopEngine()

        let headers = ["User-Agent": resolved.userAgent]
        let asset = AVURLAsset(url: resolved.audioURL, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
        let item = AVPlayerItem(asset: asset)
        item.audioTimePitchAlgorithm = abs(pitch - 1.0) < 0.005 ? .spectral : .varispeed

        let player = AVPlayer(playerItem: item)
        player.automaticallyWaitsToMinimizeStalling = true
        avPlayer = player

        engineModeLabel = abs(pitch - 1.0) < 0.005 ? "Native Speed" : "Native Varispeed"

        avStatusObserver = item.observe(\.status, options: [.new]) { [weak self] observedItem, _ in
            guard let self else { return }
            Task { @MainActor in
                if observedItem.status == .readyToPlay, self.isPlaying, let p = self.avPlayer {
                    p.rate = Float(self.speed)
                }
            }
        }

        let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
        avTimeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            guard let self else { return }
            Task { @MainActor in
                let sec = time.seconds
                if sec.isFinite { self.currentTime = sec }
                if let itemDur = self.avPlayer?.currentItem?.duration.seconds, itemDur.isFinite && itemDur > 0 {
                    self.duration = itemDur
                }
                self.updateNowPlayingInfo()
            }
        }

        avEndObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                self?.handleTrackEnded()
            }
        }

        if startAt > 0.1 {
            player.seek(to: CMTime(seconds: startAt, preferredTimescale: 600))
        }
        if autoPlay {
            player.play()
            player.rate = Float(speed)
            isPlaying = true
            statusText = "Playing"
        } else {
            isPlaying = false
            statusText = "Paused"
        }
        updateNowPlayingInfo()
    }

    // MARK: - Mode B: Unified AVAudioEngine (Live Real-Time Speed & Pitch)

    private func probeTotalLength(resolved: ResolvedStream) async throws -> Int64 {
        if resolved.contentLength > 0 { return resolved.contentLength }
        var req = URLRequest(url: resolved.audioURL)
        req.setValue(resolved.userAgent, forHTTPHeaderField: "User-Agent")
        req.setValue("bytes=0-0", forHTTPHeaderField: "Range")
        let (_, response) = try await URLSession.shared.data(for: req)
        if let http = response as? HTTPURLResponse {
            if let rangeHeader = http.value(forHTTPHeaderField: "Content-Range"),
               let slashIdx = rangeHeader.lastIndex(of: "/") {
                let totalStr = String(rangeHeader[rangeHeader.index(after: slashIdx)...])
                if let total = Int64(totalStr), total > 0 {
                    return total
                }
            }
            if http.expectedContentLength > 1 {
                return http.expectedContentLength
            }
        }
        return 0
    }

    nonisolated private static func fetchRangeChunk(url: URL, userAgent: String, start: Int64, end: Int64) async throws -> Data {
        var req = URLRequest(url: url)
        req.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        req.setValue("bytes=\(start)-\(end)", forHTTPHeaderField: "Range")
        let (data, response) = try await URLSession.shared.data(for: req)
        if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
            throw YouTubeExtractorError.unplayable("Stream HTTP \(http.statusCode)")
        }
        return data
    }

    private func ensureCachedAudioFile(resolved: ResolvedStream) async throws -> URL {
        if let local = localCachedURL,
           engineUsingFileId == resolved.track.id,
           FileManager.default.fileExists(atPath: local.path) {
            return local
        }

        statusText = "Buffering audio..."
        let dest = FileManager.default.temporaryDirectory.appendingPathComponent("\(resolved.track.id).m4a")
        try? FileManager.default.removeItem(at: dest)

        let totalBytes = try await probeTotalLength(resolved: resolved)
        if totalBytes <= 0 {
            var req = URLRequest(url: resolved.audioURL)
            req.setValue(resolved.userAgent, forHTTPHeaderField: "User-Agent")
            let (tempURL, response) = try await URLSession.shared.download(for: req)
            if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
                throw YouTubeExtractorError.unplayable("Stream HTTP \(http.statusCode)")
            }
            try FileManager.default.moveItem(at: tempURL, to: dest)
            localCachedURL = dest
            engineUsingFileId = resolved.track.id
            return dest
        }

        // Download in 512 KB HTTP Range chunks (bypasses googlevideo single-GET 35 KB/s throttling)
        FileManager.default.createFile(atPath: dest.path, contents: nil)
        let handle = try FileHandle(forWritingTo: dest)
        defer { try? handle.close() }

        let chunkSize: Int64 = 524_288
        var ranges: [(Int64, Int64)] = []
        var pos: Int64 = 0
        while pos < totalBytes {
            let end = min(totalBytes - 1, pos + chunkSize - 1)
            ranges.append((pos, end))
            pos += chunkSize
        }

        var nextIndex = 0
        var downloadedBytes: Int64 = 0
        let maxConcurrency = 4

        try await withThrowingTaskGroup(of: (Int64, Data).self) { group in
            let initialCount = min(maxConcurrency, ranges.count)
            for _ in 0..<initialCount {
                let (s, e) = ranges[nextIndex]
                nextIndex += 1
                group.addTask {
                    let chunk = try await Self.fetchRangeChunk(url: resolved.audioURL, userAgent: resolved.userAgent, start: s, end: e)
                    return (s, chunk)
                }
            }

            while let (offset, data) = try await group.next() {
                try handle.seek(toOffset: UInt64(offset))
                try handle.write(contentsOf: data)
                downloadedBytes += Int64(data.count)
                let pct = min(100, Int((Double(downloadedBytes) / Double(totalBytes)) * 100.0))
                statusText = "Buffering \(pct)%..."

                if nextIndex < ranges.count {
                    let (s, e) = ranges[nextIndex]
                    nextIndex += 1
                    group.addTask {
                        let chunk = try await Self.fetchRangeChunk(url: resolved.audioURL, userAgent: resolved.userAgent, start: s, end: e)
                        return (s, chunk)
                    }
                }
            }
        }

        localCachedURL = dest
        engineUsingFileId = resolved.track.id
        return dest
    }

    private func startEngineBackend(resolved: ResolvedStream, startAt: Double, autoPlay: Bool) async throws {
        stopAVPlayer()
        stopEngine()

        let fileURL = try await ensureCachedAudioFile(resolved: resolved)
        let file = try AVAudioFile(forReading: fileURL)
        audioFile = file
        engineSampleRate = file.processingFormat.sampleRate
        duration = Double(file.length) / engineSampleRate

        let engine = AVAudioEngine()
        let node = AVAudioPlayerNode()
        let varispeed = AVAudioUnitVarispeed()
        let timePitch = AVAudioUnitTimePitch()

        engine.attach(node)
        engine.attach(varispeed)
        engine.attach(timePitch)
        engine.connect(node, to: varispeed, format: file.processingFormat)
        engine.connect(varispeed, to: timePitch, format: file.processingFormat)
        engine.connect(timePitch, to: engine.mainMixerNode, format: file.processingFormat)

        audioEngine = engine
        playerNode = node
        varispeedUnit = varispeed
        timePitchUnit = timePitch

        updateEngineUnits()
        try engine.start()

        scheduleEngineSegment(fromSeconds: startAt, playAfter: autoPlay)

        engineTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
            guard let self else { return }
            Task { @MainActor in
                self.refreshEnginePosition()
            }
        }
    }

    private func updateEngineUnits() {
        guard let vs = varispeedUnit, let tp = timePitchUnit else { return }
        if abs(pitch - speed) < 0.005 && abs(pitch - 1.0) >= 0.005 {
            vs.rate = Float(speed)
            vs.bypass = false
            tp.rate = 1.0
            tp.pitch = 0.0
            tp.bypass = true
            engineModeLabel = "Native Varispeed"
        } else {
            vs.rate = 1.0
            vs.bypass = true
            tp.rate = Float(speed)
            tp.pitch = Float(1200.0 * log2(max(0.25, pitch)))
            tp.bypass = abs(speed - 1.0) < 0.005 && abs(pitch - 1.0) < 0.005
            engineModeLabel = abs(pitch - 1.0) < 0.005 ? "Native Speed" : "Independent Pitch"
        }
    }

    private func scheduleEngineSegment(fromSeconds seconds: Double, playAfter: Bool) {
        guard let node = playerNode, let file = audioFile else { return }
        node.stop()

        let totalFrames = file.length
        let clampedSec = max(0, min(seconds, duration))
        let startFrame = min(totalFrames, AVAudioFramePosition(clampedSec * engineSampleRate))
        let remaining = AVAudioFrameCount(max(0, totalFrames - startFrame))
        engineStartSample = startFrame
        currentTime = Double(startFrame) / engineSampleRate

        guard remaining > 0 else {
            isPlaying = false
            enginePaused = true
            statusText = "Ended"
            updateNowPlayingInfo()
            return
        }

        segmentToken &+= 1
        let activeToken = segmentToken
        node.scheduleSegment(file, startingFrame: startFrame, frameCount: remaining, at: nil) { [weak self] in
            Task { @MainActor in
                guard let self,
                      self.segmentToken == activeToken,
                      !self.enginePaused,
                      !self.isSwitchingBackend else { return }
                self.currentTime = self.duration
                self.handleTrackEnded()
            }
        }

        if playAfter {
            if audioEngine?.isRunning == false {
                try? audioEngine?.start()
            }
            node.play()
            enginePaused = false
            isPlaying = true
            statusText = "Playing"
        } else {
            enginePaused = true
            isPlaying = false
            statusText = "Paused"
        }
        updateNowPlayingInfo()
    }

    private func refreshEnginePosition() {
        guard let node = playerNode, !enginePaused,
              let nodeTime = node.lastRenderTime,
              let playerTime = node.playerTime(forNodeTime: nodeTime) else {
            return
        }
        let pos = Double(engineStartSample + playerTime.sampleTime) / engineSampleRate
        if pos.isFinite && pos >= 0 {
            currentTime = min(duration, pos)
            updateNowPlayingInfo()
        }
    }

    // MARK: - Transport & Parameter Updates

    func togglePlayPause() {
        if isPlaying { pause() } else { play() }
    }

    func play() {
        configureAudioSession()
        if let player = avPlayer {
            player.play()
            player.rate = Float(speed)
            isPlaying = true
            statusText = "Playing"
        } else if let node = playerNode {
            if audioEngine?.isRunning == false {
                try? audioEngine?.start()
            }
            node.play()
            enginePaused = false
            isPlaying = true
            statusText = "Playing"
        }
        updateNowPlayingInfo()
        broadcastHostState(immediate: true)
    }

    func pause() {
        if let player = avPlayer {
            player.pause()
            isPlaying = false
            statusText = "Paused"
        } else if let node = playerNode {
            refreshEnginePosition()
            node.pause()
            enginePaused = true
            isPlaying = false
            statusText = "Paused"
        }
        updateNowPlayingInfo()
        broadcastHostState(immediate: true)
    }

    func seek(by delta: Double) {
        seek(to: currentTime + delta)
    }

    func seek(to targetSeconds: Double) {
        let clamped = max(0, min(targetSeconds, duration > 0 ? duration : targetSeconds))
        currentTime = clamped
        if let player = avPlayer {
            player.seek(to: CMTime(seconds: clamped, preferredTimescale: 600))
        } else if playerNode != nil {
            scheduleEngineSegment(fromSeconds: clamped, playAfter: isPlaying)
        }
        updateNowPlayingInfo()
        broadcastHostState(immediate: true)
    }

    func resetSpeedAndPitch() {
        speed = 1.0
        pitch = 1.0
    }

    private func applySpeedAndPitch() {
        guard let resolved = resolvedStream, !isSwitchingBackend else {
            engineModeLabel = (abs(pitch - speed) < 0.005 && abs(pitch - 1.0) >= 0.005)
                ? "Native Varispeed"
                : (abs(pitch - 1.0) < 0.005 ? "Native Speed" : "Independent Pitch")
            return
        }

        // If AVAudioEngine is active, keep using it for instantaneous real-time updates
        if audioEngine != nil {
            updateEngineUnits()
            updateNowPlayingInfo()
            broadcastHostState(immediate: false)
            return
        }

        // Long >20m track currently streaming via AVPlayer
        if needsIndependentPitchEngine {
            let fallbackAt = currentTime
            let wasPlaying = isPlaying
            isSwitchingBackend = true
            Task { @MainActor in
                defer { self.isSwitchingBackend = false }
                do {
                    _ = try await self.ensureCachedAudioFile(resolved: resolved)
                    guard self.needsIndependentPitchEngine else {
                        self.isSwitchingBackend = false
                        self.applySpeedAndPitch()
                        return
                    }
                    let liveTime = self.avPlayer?.currentTime().seconds
                    let resumeAt = (liveTime != nil && liveTime!.isFinite) ? liveTime! : fallbackAt
                    try await self.startEngineBackend(resolved: resolved, startAt: resumeAt, autoPlay: self.avPlayer != nil ? self.isPlaying : wasPlaying)
                } catch {
                    self.statusText = error.localizedDescription
                }
            }
            return
        }

        if let player = avPlayer {
            let targetAlgo: AVAudioTimePitchAlgorithm = abs(pitch - 1.0) < 0.005 ? .spectral : .varispeed
            if let item = player.currentItem, item.audioTimePitchAlgorithm != targetAlgo {
                let wasPlaying = isPlaying
                if wasPlaying { player.pause() }
                item.audioTimePitchAlgorithm = targetAlgo
                if wasPlaying {
                    player.play()
                    player.rate = Float(speed)
                }
            } else if isPlaying {
                player.rate = Float(speed)
            }
            engineModeLabel = abs(pitch - 1.0) < 0.005 ? "Native Speed" : "Native Varispeed"
        }
        updateNowPlayingInfo()
        broadcastHostState(immediate: false)
    }

    private func updateNowPlayingInfo() {
        guard let track = currentTrack else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: track.title,
            MPMediaItemPropertyArtist: track.channel,
            MPMediaItemPropertyPlaybackDuration: duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTime,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? speed : 0.0
        ]
        if let img = artworkImage {
            info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: img.size) { _ in img }
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        updateRemoteCommandAvailability()
    }

    private func stopAVPlayer() {
        avStatusObserver?.invalidate()
        avStatusObserver = nil
        if let obs = avTimeObserver, let p = avPlayer {
            p.removeTimeObserver(obs)
        }
        avTimeObserver = nil
        if let endObs = avEndObserver {
            NotificationCenter.default.removeObserver(endObs)
        }
        avEndObserver = nil
        avPlayer?.pause()
        avPlayer = nil
    }

    private func stopEngine() {
        segmentToken &+= 1
        engineTimer?.invalidate()
        engineTimer = nil
        enginePaused = true
        playerNode?.stop()
        audioEngine?.stop()
        playerNode = nil
        varispeedUnit = nil
        timePitchUnit = nil
        audioEngine = nil
        audioFile = nil
    }

    private func stopAllBackends() {
        stopAVPlayer()
        stopEngine()
        isPlaying = false
    }
}
