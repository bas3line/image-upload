import AppKit
import Foundation

struct ClipboardMediaInput {
    let urls: [URL]
    let temporaryURLs: Set<URL>
}

enum ClipboardMediaLoader {
    static func load(from pasteboard: NSPasteboard) throws -> ClipboardMediaInput {
        if let objects = pasteboard.readObjects(forClasses: [NSURL.self], options: [
            .urlReadingFileURLsOnly: true,
        ]) as? [URL] {
            let media = objects.filter(UploadService.isSupportedMedia)
            if !media.isEmpty {
                return ClipboardMediaInput(urls: media, temporaryURLs: [])
            }
        }

        let pngData: Data
        if let data = pasteboard.data(forType: .png) {
            pngData = data
        } else if let tiffData = pasteboard.data(forType: .tiff),
                  let representation = NSBitmapImageRep(data: tiffData),
                  let data = representation.representation(using: .png, properties: [:]) {
            pngData = data
        } else {
            throw UploadError.invalidFile("The clipboard does not contain a supported image or video.")
        }

        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("ImageUploader", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent("clipboard-\(UUID().uuidString).png")
        try pngData.write(to: url, options: .atomic)
        return ClipboardMediaInput(urls: [url], temporaryURLs: [url])
    }
}
