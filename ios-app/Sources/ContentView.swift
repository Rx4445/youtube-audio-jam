import SwiftUI

struct ContentView: View {
    @StateObject private var player = AudioJamPlayer()
    @State private var queryText: String = ""
    @State private var searchResults: [TrackInfo] = []
    @State private var isSearching: Bool = false
    @State private var isScrubbing: Bool = false
    @State private var scrubValue: Double = 0
    @State private var joinCodeInput: String = ""
    @State private var copiedCode: Bool = false

    private let accentRed = Color(red: 1.0, green: 0.306, blue: 0.271)

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            ScrollView {
                VStack(spacing: 14) {
                    headerView
                    jamCard
                    searchBarView
                    nowPlayingCard
                    controlsCard
                    if !searchResults.isEmpty {
                        resultsCard
                    }
                    if !player.queue.isEmpty {
                        queueCard
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
            }
        }
        .preferredColorScheme(.dark)
    }

    private var headerView: some View {
        HStack {
            HStack(spacing: 8) {
                Circle()
                    .fill(accentRed)
                    .frame(width: 10, height: 10)
                Text("YT Audio Jam")
                    .font(.title3.bold())
                    .foregroundColor(.white)
            }
            Spacer()
            Text(player.engineModeLabel)
                .font(.caption.weight(.semibold))
                .foregroundColor(.white)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Color(white: 0.10))
                .overlay(
                    Capsule().stroke(Color(white: 0.25), lineWidth: 1)
                )
                .clipShape(Capsule())
        }
    }

    private var jamCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                HStack(spacing: 6) {
                    Image(systemName: "dot.radiowaves.left.and.right")
                        .foregroundColor(player.jam.role == .none ? Color(white: 0.7) : accentRed)
                    Text("Jam Session")
                        .font(.caption.bold())
                        .foregroundColor(.white)
                }
                Spacer()
                Text(player.jam.connectionStatus)
                    .font(.caption2.weight(.semibold))
                    .foregroundColor(player.jam.role == .none ? Color(white: 0.7) : .white)
            }

            if player.jam.role == .none {
                HStack(spacing: 8) {
                    Button(action: { player.startHostingJam() }) {
                        Text("Host Jam")
                            .font(.caption.bold())
                            .foregroundColor(.white)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .background(accentRed)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                    }

                    TextField(
                        "",
                        text: $joinCodeInput,
                        prompt: Text("Room code")
                            .foregroundColor(Color(white: 0.6))
                    )
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled(true)
                    .padding(9)
                    .font(.caption.monospaced().bold())
                    .foregroundColor(.white)
                    .background(Color(white: 0.08))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(white: 0.24), lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 10))

                    Button(action: {
                        let code = joinCodeInput.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !code.isEmpty {
                            player.joinJam(code: code)
                        }
                    }) {
                        Text("Join")
                            .font(.caption.bold())
                            .foregroundColor(.white)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .background(Color(white: 0.16))
                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(white: 0.30), lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                }
            } else {
                HStack(spacing: 8) {
                    Text(player.jam.roomCode)
                        .font(.subheadline.monospaced().bold())
                        .foregroundColor(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(Color(white: 0.12))
                        .overlay(RoundedRectangle(cornerRadius: 10).stroke(accentRed, lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 10))

                    Button(action: {
                        UIPasteboard.general.string = player.jam.roomCode
                        copiedCode = true
                        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                            copiedCode = false
                        }
                    }) {
                        Text(copiedCode ? "Copied!" : "Copy Code")
                            .font(.caption.bold())
                            .foregroundColor(.white)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(Color(white: 0.14))
                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(white: 0.28), lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                    }

                    Spacer()

                    Button(action: { player.leaveOrEndJam() }) {
                        Text(player.jam.role == .host ? "End Jam" : "Leave")
                            .font(.caption.bold())
                            .foregroundColor(.white)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(accentRed)
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                }

                if player.jam.role == .guest {
                    Text("Synced to Host playback, Speed & Pitch. You can still + Queue songs!")
                        .font(.caption2)
                        .foregroundColor(Color(white: 0.78))
                }
            }
        }
        .padding(12)
        .background(Color(white: 0.05))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(player.jam.role == .none ? Color(white: 0.18) : accentRed, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private var searchBarView: some View {
        VStack(spacing: 8) {
            HStack(spacing: 8) {
                TextField(
                    "",
                    text: $queryText,
                    prompt: Text("Paste YouTube link or search song...")
                        .foregroundColor(Color(white: 0.6))
                )
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .submitLabel(.search)
                .onSubmit { handleSubmit(addToQueueOnly: false) }
                .padding(12)
                .foregroundColor(.white)
                .background(Color(white: 0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: 12)
                        .stroke(Color(white: 0.22), lineWidth: 1)
                )
                .clipShape(RoundedRectangle(cornerRadius: 12))

                Button(action: { handleSubmit(addToQueueOnly: false) }) {
                    Text(isSearching ? "..." : "Go")
                        .font(.subheadline.bold())
                        .foregroundColor(.white)
                        .padding(.horizontal, 18)
                        .padding(.vertical, 12)
                        .background(accentRed)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                }
                .disabled(isSearching)
            }

            if YouTubeExtractor.shared.extractVideoId(from: queryText) != nil {
                Button(action: { handleSubmit(addToQueueOnly: true) }) {
                    HStack(spacing: 6) {
                        Image(systemName: "plus.circle.fill")
                        Text("Add Link to Queue")
                    }
                    .font(.caption.bold())
                    .foregroundColor(.white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .background(Color(white: 0.12))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(white: 0.26), lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 10))
                }
            }
        }
    }

    private var nowPlayingCard: some View {
        VStack(spacing: 12) {
            HStack(spacing: 12) {
                AsyncImage(url: player.currentTrack?.thumbnailURL) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                    } else {
                        ZStack {
                            Color(white: 0.12)
                            Image(systemName: "music.note")
                                .foregroundColor(.white)
                        }
                    }
                }
                .frame(width: 64, height: 64)
                .clipShape(RoundedRectangle(cornerRadius: 10))

                VStack(alignment: .leading, spacing: 4) {
                    Text(player.currentTrack?.title ?? "No track loaded")
                        .font(.subheadline.bold())
                        .foregroundColor(.white)
                        .lineLimit(1)
                    Text(player.currentTrack?.channel ?? "Paste a YouTube URL or search above")
                        .font(.caption)
                        .foregroundColor(Color(white: 0.8))
                        .lineLimit(1)
                }
                Spacer()
            }

            VStack(spacing: 4) {
                Slider(
                    value: Binding(
                        get: { isScrubbing ? scrubValue : player.currentTime },
                        set: { scrubValue = $0 }
                    ),
                    in: 0...max(player.duration, 1),
                    onEditingChanged: { editing in
                        isScrubbing = editing
                        if !editing {
                            player.seek(to: scrubValue)
                        }
                    }
                )
                .tint(accentRed)

                HStack {
                    Text(YouTubeExtractor.formatDuration(isScrubbing ? scrubValue : player.currentTime))
                    Spacer()
                    Text(YouTubeExtractor.formatDuration(player.duration))
                }
                .font(.caption2.monospacedDigit())
                .foregroundColor(.white)
            }

            HStack(spacing: 10) {
                Button(action: { player.previousTrack() }) {
                    Image(systemName: "backward.end.fill")
                        .font(.caption.bold())
                        .foregroundColor(player.currentTrack == nil ? Color(white: 0.4) : .white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(Color(white: 0.12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(white: 0.25), lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                }
                .disabled(player.currentTrack == nil)

                Button(action: { player.seek(by: -15) }) {
                    Text("-15s")
                        .font(.caption.bold())
                        .foregroundColor(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(Color(white: 0.12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(white: 0.25), lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                }

                Button(action: { player.togglePlayPause() }) {
                    Text(player.isPlaying ? "Pause" : "Play")
                        .font(.subheadline.bold())
                        .foregroundColor(.white)
                        .padding(.horizontal, 24)
                        .padding(.vertical, 11)
                        .background(accentRed)
                        .clipShape(Capsule())
                }
                .disabled(player.currentTrack == nil || player.isLoading)

                Button(action: { player.seek(by: 15) }) {
                    Text("+15s")
                        .font(.caption.bold())
                        .foregroundColor(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(Color(white: 0.12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(white: 0.25), lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                }

                Button(action: { player.nextTrack() }) {
                    Image(systemName: "forward.end.fill")
                        .font(.caption.bold())
                        .foregroundColor(player.hasNext ? .white : Color(white: 0.4))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(Color(white: 0.12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(white: 0.25), lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                }
                .disabled(!player.hasNext)
            }
        }
        .padding(14)
        .background(Color(white: 0.05))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color(white: 0.18), lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private var controlsCard: some View {
        VStack(spacing: 14) {
            Toggle(isOn: $player.linkSpeedAndPitch) {
                Text("Link Speed & Pitch (YMusic Varispeed)")
                    .font(.footnote.weight(.medium))
                    .foregroundColor(.white)
            }
            .tint(accentRed)
            .padding(10)
            .background(Color(white: 0.08))
            .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(white: 0.18), lineWidth: 1))
            .clipShape(RoundedRectangle(cornerRadius: 12))

            VStack(spacing: 6) {
                HStack {
                    Text("Speed")
                    Spacer()
                    Text(String(format: "%.2fx", player.speed)).bold().monospacedDigit()
                }
                .font(.footnote)
                .foregroundColor(.white)

                Slider(value: $player.speed, in: 0.5...2.0, step: 0.01)
                    .tint(accentRed)
            }

            VStack(spacing: 6) {
                HStack {
                    Text("Pitch")
                    Spacer()
                    Text(String(format: "%.2fx", player.pitch)).bold().monospacedDigit()
                }
                .font(.footnote)
                .foregroundColor(.white)

                Slider(value: $player.pitch, in: 0.5...2.0, step: 0.01)
                    .tint(accentRed)
            }

            HStack(spacing: 8) {
                ForEach([0.85, 1.00, 1.15, 1.20], id: \.self) { val in
                    Button(action: {
                        player.speed = val
                    }) {
                        Text(String(format: "%.2fx", val))
                            .font(.caption.bold())
                            .foregroundColor(.white)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 9)
                            .background(Color(white: 0.10))
                            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(white: 0.24), lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 10))
                    }
                }
            }

            Button(action: { player.resetSpeedAndPitch() }) {
                Text("Reset Speed & Pitch (1.00x)")
                    .font(.caption.weight(.semibold))
                    .foregroundColor(.white)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 10)
                    .background(Color(white: 0.10))
                    .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(white: 0.24), lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 10))
            }

            Text(player.statusText)
                .font(.caption)
                .foregroundColor(.white)
                .multilineTextAlignment(.center)
        }
        .padding(14)
        .background(Color(white: 0.05))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color(white: 0.18), lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private var resultsCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Search Results")
                    .font(.caption.bold())
                    .foregroundColor(.white)
                Spacer()
                Button("Close") {
                    searchResults = []
                }
                .font(.caption)
                .foregroundColor(Color(white: 0.75))
            }

            ForEach(searchResults) { item in
                HStack(spacing: 8) {
                    Button(action: {
                        searchResults = []
                        player.playNow(item)
                    }) {
                        HStack(spacing: 10) {
                            AsyncImage(url: item.thumbnailURL) { phase in
                                if let img = phase.image {
                                    img.resizable().scaledToFill()
                                } else {
                                    Color(white: 0.14)
                                }
                            }
                            .frame(width: 56, height: 42)
                            .clipShape(RoundedRectangle(cornerRadius: 6))

                            VStack(alignment: .leading, spacing: 2) {
                                Text(item.title)
                                    .font(.caption.weight(.semibold))
                                    .foregroundColor(.white)
                                    .lineLimit(1)
                                Text(item.durationText.isEmpty ? item.channel : "\(item.channel) · \(item.durationText)")
                                    .font(.caption2)
                                    .foregroundColor(Color(white: 0.78))
                                    .lineLimit(1)
                            }
                            Spacer()
                        }
                    }

                    Button(action: {
                        player.enqueue(item)
                    }) {
                        Text("+ Queue")
                            .font(.caption2.bold())
                            .foregroundColor(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .background(Color(white: 0.16))
                            .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color(white: 0.30), lineWidth: 1))
                            .clipShape(RoundedRectangle(cornerRadius: 8))
                    }
                }
                .padding(8)
                .background(Color(white: 0.08))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(white: 0.18), lineWidth: 1))
                .clipShape(RoundedRectangle(cornerRadius: 12))
            }
        }
        .padding(14)
        .background(Color(white: 0.05))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color(white: 0.18), lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private var queueCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Queue (\(player.queue.count))")
                    .font(.caption.bold())
                    .foregroundColor(.white)
                Spacer()
                Button("Clear") {
                    player.clearQueue()
                }
                .font(.caption.bold())
                .foregroundColor(accentRed)
            }

            ForEach(Array(player.queue.enumerated()), id: \.element.id) { index, qItem in
                let isCurrent = player.currentQueueIndex == index
                HStack(spacing: 8) {
                    Button(action: {
                        Task { await player.playQueueItem(at: index) }
                    }) {
                        HStack(spacing: 10) {
                            Image(systemName: isCurrent ? "speaker.wave.2.fill" : "music.note")
                                .font(.caption)
                                .foregroundColor(isCurrent ? accentRed : Color(white: 0.7))
                                .frame(width: 18)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(qItem.track.title)
                                    .font(.caption.weight(isCurrent ? .bold : .medium))
                                    .foregroundColor(.white)
                                    .lineLimit(1)
                                Text(qItem.track.durationText.isEmpty ? qItem.track.channel : "\(qItem.track.channel) · \(qItem.track.durationText)")
                                    .font(.caption2)
                                    .foregroundColor(Color(white: 0.78))
                                    .lineLimit(1)
                            }
                            Spacer()
                        }
                    }

                    HStack(spacing: 4) {
                        Button(action: { player.moveQueueItem(at: index, offset: -1) }) {
                            Image(systemName: "chevron.up")
                                .font(.caption2.bold())
                                .foregroundColor(index > 0 ? .white : Color(white: 0.35))
                                .padding(6)
                        }
                        .disabled(index == 0)

                        Button(action: { player.moveQueueItem(at: index, offset: 1) }) {
                            Image(systemName: "chevron.down")
                                .font(.caption2.bold())
                                .foregroundColor(index + 1 < player.queue.count ? .white : Color(white: 0.35))
                                .padding(6)
                        }
                        .disabled(index + 1 >= player.queue.count)

                        Button(action: { player.removeFromQueue(at: index) }) {
                            Image(systemName: "xmark")
                                .font(.caption2.bold())
                                .foregroundColor(Color(white: 0.8))
                                .padding(6)
                        }
                    }
                }
                .padding(8)
                .background(isCurrent ? Color(white: 0.13) : Color(white: 0.08))
                .overlay(
                    RoundedRectangle(cornerRadius: 12)
                        .stroke(isCurrent ? accentRed : Color(white: 0.18), lineWidth: 1)
                )
                .clipShape(RoundedRectangle(cornerRadius: 12))
            }
        }
        .padding(14)
        .background(Color(white: 0.05))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color(white: 0.18), lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private func handleSubmit(addToQueueOnly: Bool) {
        let q = queryText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }

        if let videoId = YouTubeExtractor.shared.extractVideoId(from: q) {
            searchResults = []
            queryText = ""
            if addToQueueOnly {
                player.statusText = "Adding to queue..."
                Task { await player.enqueueVideoId(videoId) }
            } else {
                Task {
                    do {
                        let resolved = try await YouTubeExtractor.shared.resolveStream(videoId: videoId)
                        player.playNow(resolved.track)
                    } catch {
                        player.statusText = error.localizedDescription
                    }
                }
            }
            return
        }

        isSearching = true
        player.statusText = "Searching YouTube..."
        Task {
            defer { isSearching = false }
            do {
                let items = try await YouTubeExtractor.shared.search(query: q)
                searchResults = items
                player.statusText = items.isEmpty ? "No results found" : "Found \(items.count) results"
            } catch {
                player.statusText = "Search error: \(error.localizedDescription)"
            }
        }
    }
}
