import SwiftUI
import UniformTypeIdentifiers

struct UploaderView: View {
    @ObservedObject var model: UploadModel
    @State private var isDropTargeted = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            header
            dropZone
            status
            actions

            if !model.recentUploads.isEmpty {
                Divider()
                recentUploads
            }

            Divider()
            footer
        }
        .padding(16)
        .frame(width: 370)
        .background(
            LinearGradient(
                colors: [Color(nsColor: .windowBackgroundColor), Color.accentColor.opacity(0.05)],
                startPoint: .top,
                endPoint: .bottom
            )
        )
    }

    private var header: some View {
        HStack(spacing: 10) {
            Image(systemName: "photo.stack.fill")
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(.tint)
            VStack(alignment: .leading, spacing: 1) {
                Text("Media Drop")
                    .font(.headline)
                Text("images.yshubham.com")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if model.isUploading {
                ProgressView()
                    .controlSize(.small)
            }
        }
    }

    private var dropZone: some View {
        VStack(spacing: 8) {
            Image(systemName: isDropTargeted ? "arrow.down.circle.fill" : "square.and.arrow.up")
                .font(.system(size: 30, weight: .medium))
                .foregroundStyle(isDropTargeted ? Color.accentColor : .secondary)
            Text(isDropTargeted ? "Release to upload" : "Drop images or videos here")
                .font(.system(.body, design: .rounded, weight: .semibold))
            Text("Images plus MP4, MOV, M4V, WebM and MKV up to 5 GiB")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, minHeight: 112)
        .background(
            RoundedRectangle(cornerRadius: 14)
                .fill(isDropTargeted ? Color.accentColor.opacity(0.12) : Color.primary.opacity(0.035))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(
                    isDropTargeted ? Color.accentColor : Color.secondary.opacity(0.4),
                    style: StrokeStyle(lineWidth: 1.5, dash: [6, 5])
                )
        )
        .onDrop(
            of: [UTType.fileURL.identifier],
            isTargeted: $isDropTargeted,
            perform: loadDroppedFiles
        )
    }

    private var status: some View {
        HStack(alignment: .top, spacing: 7) {
            Image(systemName: model.statusIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                .foregroundStyle(model.statusIsError ? Color.orange : Color.green)
            Text(model.progressText ?? model.statusMessage)
                .font(.caption)
                .foregroundStyle(model.statusIsError ? Color.primary : .secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func loadDroppedFiles(_ providers: [NSItemProvider]) -> Bool {
        let fileProviders = providers.filter { $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) }
        guard !fileProviders.isEmpty else { return false }

        let group = DispatchGroup()
        let lock = NSLock()
        var urls: [URL] = []
        for provider in fileProviders {
            group.enter()
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                if let url = DroppedFileLoader.decode(item) {
                    lock.lock()
                    urls.append(url)
                    lock.unlock()
                }
                group.leave()
            }
        }
        group.notify(queue: .main) {
            model.upload(urls)
        }
        return true
    }

    private var actions: some View {
        HStack(spacing: 8) {
            Button(action: model.chooseImages) {
                Label("Choose Media", systemImage: "folder")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(model.isUploading)

            Button(action: model.uploadClipboard) {
                Label("Clipboard", systemImage: "clipboard")
            }
            .buttonStyle(.bordered)
            .disabled(model.isUploading)
        }
    }

    private var recentUploads: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("RECENT")
                .font(.caption2.weight(.bold))
                .foregroundStyle(.secondary)

            ForEach(model.recentUploads.prefix(4)) { upload in
                HStack(spacing: 8) {
                    Image(systemName: UploadService.isVideo(upload.url) ? "film" : "photo")
                        .foregroundStyle(.secondary)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(upload.filename)
                            .font(.caption.weight(.medium))
                            .lineLimit(1)
                        Text(upload.url.absoluteString)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    Button {
                        model.copy(upload.url)
                    } label: {
                        Image(systemName: "doc.on.doc")
                    }
                    .buttonStyle(.plain)
                    .help("Copy link")
                    Button {
                        model.open(upload.url)
                    } label: {
                        Image(systemName: "arrow.up.right.square")
                    }
                    .buttonStyle(.plain)
                    .help("Open image")
                }
            }
        }
    }

    private var footer: some View {
        HStack {
            Toggle("Open at login", isOn: Binding(
                get: { model.launchAtLogin },
                set: model.setLaunchAtLogin
            ))
            .toggleStyle(.checkbox)
            .font(.caption)
            Spacer()
            Button("Quit", action: model.quit)
                .buttonStyle(.plain)
                .font(.caption)
                .foregroundStyle(.secondary)
        }
    }
}
