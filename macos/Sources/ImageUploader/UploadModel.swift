import AppKit
import Foundation
import ServiceManagement
import UniformTypeIdentifiers
import UserNotifications

struct RecentUpload: Codable, Identifiable {
    let id: UUID
    let filename: String
    let uploadedAt: Date
    let url: URL
}

@MainActor
final class UploadModel: ObservableObject {
    @Published private(set) var isUploading = false
    @Published private(set) var launchAtLogin = false
    @Published private(set) var progressText: String?
    @Published private(set) var recentUploads: [RecentUpload] = []
    @Published private(set) var statusMessage = "Drop an image or video, or choose one below."
    @Published private(set) var statusIsError = false

    private let recentUploadsKey = "recentUploads"

    init() {
        loadRecentUploads()
        launchAtLogin = SMAppService.mainApp.status == .enabled
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
    }

    func chooseImages() {
        let panel = NSOpenPanel()
        panel.title = "Choose images or videos to upload"
        panel.prompt = "Upload"
        panel.allowedContentTypes = [.image, .movie]
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        guard panel.runModal() == .OK else { return }
        upload(panel.urls)
    }

    func uploadClipboard() {
        let pasteboard = NSPasteboard.general
        if let objects = pasteboard.readObjects(forClasses: [NSURL.self], options: [
            .urlReadingFileURLsOnly: true,
        ]) as? [URL] {
            let media = objects.filter(UploadService.isSupportedMedia)
            if !media.isEmpty {
                upload(media)
                return
            }
        }

        do {
            let temporaryImage = try writeClipboardImage(pasteboard)
            upload([temporaryImage], removeAfterUpload: [temporaryImage])
        } catch {
            showError(error)
        }
    }

    func upload(_ urls: [URL]) {
        upload(urls, removeAfterUpload: [])
    }

    func copy(_ url: URL) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(url.absoluteString, forType: .string)
        statusIsError = false
        statusMessage = "Copied link to clipboard."
    }

    func open(_ url: URL) {
        NSWorkspace.shared.open(url)
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        do {
            if enabled {
                try SMAppService.mainApp.register()
            } else {
                try SMAppService.mainApp.unregister()
            }
            launchAtLogin = SMAppService.mainApp.status == .enabled
            statusIsError = false
            statusMessage = launchAtLogin ? "The uploader will open at login." : "Launch at login is off."
        } catch {
            launchAtLogin = SMAppService.mainApp.status == .enabled
            showError(error)
        }
    }

    func quit() {
        NSApplication.shared.terminate(nil)
    }

    private func upload(_ urls: [URL], removeAfterUpload temporaryURLs: Set<URL>) {
        guard !isUploading else {
            statusIsError = true
            statusMessage = "Wait for the current upload to finish."
            return
        }

        let supported = urls.filter(UploadService.isSupportedMedia)
        guard !supported.isEmpty else {
            statusIsError = true
            statusMessage = "No supported image or video files were selected."
            return
        }

        Task {
            isUploading = true
            statusIsError = false
            defer {
                isUploading = false
                progressText = nil
                for url in temporaryURLs {
                    try? FileManager.default.removeItem(at: url)
                }
            }

            var completed = 0
            var lastResult: UploadResponse?
            for url in supported {
                progressText = "Uploading \(completed + 1) of \(supported.count): \(url.lastPathComponent)"
                do {
                    let itemNumber = completed + 1
                    let itemCount = supported.count
                    let filename = url.lastPathComponent
                    let result = try await UploadService.upload(fileURL: url) { [weak self] sent, total in
                        Task { @MainActor in
                            let percentage = total > 0 ? Int((Double(sent) / Double(total)) * 100) : 0
                            self?.progressText = "Uploading \(itemNumber) of \(itemCount): \(filename) (\(percentage)%)"
                        }
                    }
                    completed += 1
                    lastResult = result
                    addRecent(filename: url.lastPathComponent, result: result)
                } catch {
                    showError(error)
                    return
                }
            }

            guard let lastResult else { return }
            copy(lastResult.url)
            statusMessage = completed == 1
                ? "Uploaded and copied the image link."
                : "Uploaded \(completed) images. Copied the last link."
            sendNotification(count: completed, url: lastResult.url)
        }
    }

    private func addRecent(filename: String, result: UploadResponse) {
        recentUploads.insert(
            RecentUpload(id: UUID(), filename: filename, uploadedAt: Date(), url: result.url),
            at: 0
        )
        recentUploads = Array(recentUploads.prefix(6))
        if let data = try? JSONEncoder().encode(recentUploads) {
            UserDefaults.standard.set(data, forKey: recentUploadsKey)
        }
    }

    private func loadRecentUploads() {
        guard let data = UserDefaults.standard.data(forKey: recentUploadsKey),
              let uploads = try? JSONDecoder().decode([RecentUpload].self, from: data)
        else { return }
        recentUploads = uploads
    }

    private func writeClipboardImage(_ pasteboard: NSPasteboard) throws -> URL {
        let pngData: Data
        if let data = pasteboard.data(forType: .png) {
            pngData = data
        } else if let tiffData = pasteboard.data(forType: .tiff),
                  let representation = NSBitmapImageRep(data: tiffData),
                  let data = representation.representation(using: .png, properties: [:]) {
            pngData = data
        } else {
            throw UploadError.invalidFile("The clipboard does not contain an image.")
        }

        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("ImageUploader", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent("clipboard-\(UUID().uuidString).png")
        try pngData.write(to: url, options: .atomic)
        return url
    }

    private func showError(_ error: Error) {
        statusIsError = true
        statusMessage = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        NSSound.beep()
    }

    private func sendNotification(count: Int, url: URL) {
        let content = UNMutableNotificationContent()
        content.title = count == 1 ? "Media uploaded" : "\(count) media files uploaded"
        content.body = "The latest link is on your clipboard."
        content.sound = .default
        content.userInfo = ["url": url.absoluteString]
        let request = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }
}
