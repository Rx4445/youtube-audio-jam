import SwiftUI

struct ContentView: View {
    @StateObject private var player = AudioJamPlayer()
    @State private var queryText: String = ""
    @State private var searchResults: [TrackInfo] = []
    @State private var isSearching: Bool = false
    @State private var isScrubbing: Bool = false
    @State private var scrubValue: Double = 0

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            ScrollView {
                VStack(spacing: 14) {
                    headerView
                    searchBarView
                    nowPlayingCard
                    controlsCard
                    if !searchResults.isEmpty {
                        resultsCard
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
                    .fill(Color(red: 1.0, green: 0.306, blue: 0.271))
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

    private var searchBarView: some View {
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
            .onSubmit { handleSubmit() }
            .padding(12)
            .foregroundColor(.white)
            .background(Color(white: 0.08))
            .overlay(
                RoundedRectangle(cornerRadius: 12)
                    .stroke(Color(white: 0.22), lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 12))

            Button(action: handleSubmit) {
                Text(isSearching ? "..." : "Go")
                    .font(.subheadline.bold())
                    .foregroundColor(.white)
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)
                    .background(Color(red: 1.0, green: 0.306, blue: 0.271))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
            }
            .disabled(isSearching)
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
                .tint(Color(red: 1.0, green: 0.306, blue: 0.271))

                HStack {
                    Text(YouTubeExtractor.formatDuration(isScrubbing ? scrubValue : player.currentTime))
                    Spacer()
                    Text(YouTubeExtractor.formatDuration(player.duration))
                }
                .font(.caption2.monospacedDigit())
                .foregroundColor(.white)
            }

            HStack(spacing: 16) {
                Button(action: { player.seek(by: -15) }) {
                    Text("-15s")
                        .font(.caption.bold())
                        .foregroundColor(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(Color(white: 0.12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(white: 0.25), lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                }

                Button(action: { player.togglePlayPause() }) {
                    Text(player.isPlaying ? "Pause" : "Play")
                        .font(.subheadline.bold())
                        .foregroundColor(.white)
                        .padding(.horizontal, 30)
                        .padding(.vertical, 12)
                        .background(Color(red: 1.0, green: 0.306, blue: 0.271))
                        .clipShape(Capsule())
                }
                .disabled(player.currentTrack == nil || player.isLoading)

                Button(action: { player.seek(by: 15) }) {
                    Text("+15s")
                        .font(.caption.bold())
                        .foregroundColor(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(Color(white: 0.12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(white: 0.25), lineWidth: 1))
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                }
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
            .tint(Color(red: 1.0, green: 0.306, blue: 0.271))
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
                    .tint(Color(red: 1.0, green: 0.306, blue: 0.271))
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
                    .tint(Color(red: 1.0, green: 0.306, blue: 0.271))
            }

            HStack(spacing: 8) {
                ForEach([0.85, 1.00, 1.15, 1.20], id: \.self) { val in
                    Button(action: {
                        player.speed = val
                        player.pitch = val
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
        VStack(spacing: 8) {
            ForEach(searchResults) { item in
                Button(action: {
                    searchResults = []
                    Task { await player.load(videoId: item.id) }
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
                    .padding(8)
                    .background(Color(white: 0.08))
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(white: 0.18), lineWidth: 1))
                    .clipShape(RoundedRectangle(cornerRadius: 12))
                }
            }
        }
        .padding(14)
        .background(Color(white: 0.05))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(Color(white: 0.18), lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 16))
    }

    private func handleSubmit() {
        let q = queryText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return }

        if let videoId = YouTubeExtractor.shared.extractVideoId(from: q) {
            searchResults = []
            Task { await player.load(videoId: videoId) }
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
