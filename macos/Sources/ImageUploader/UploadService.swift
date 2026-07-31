import CryptoKit
import Foundation
import UniformTypeIdentifiers

struct UploadResponse: Decodable {
    let checksum: String
    let duplicate: Bool
    let etag: String
    let key: String
    let size: Int
    let url: URL
}

private struct ErrorResponse: Decodable {
    let error: String
}

enum UploadError: LocalizedError {
    case configuration(String)
    case invalidFile(String)
    case server(String)
    case unexpectedResponse

    var errorDescription: String? {
        switch self {
        case .configuration(let message), .invalidFile(let message), .server(let message):
            return message
        case .unexpectedResponse:
            return "The upload server returned an unexpected response."
        }
    }
}

enum UploadService {
    static let endpoint = URL(string: "https://image-upload.yshubham.com/v1/images")!
    static let maximumBytes = 50 * 1024 * 1024

    private static let mimeTypes: [String: String] = [
        "avif": "image/avif",
        "bmp": "image/bmp",
        "gif": "image/gif",
        "heic": "image/heic",
        "heif": "image/heif",
        "jpe": "image/jpeg",
        "jpeg": "image/jpeg",
        "jpg": "image/jpeg",
        "png": "image/png",
        "tif": "image/tiff",
        "tiff": "image/tiff",
        "webp": "image/webp",
    ]

    static func upload(fileURL: URL) async throws -> UploadResponse {
        guard fileURL.isFileURL else {
            throw UploadError.invalidFile("Only local image files can be uploaded.")
        }

        let values = try fileURL.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard values.isRegularFile == true, let fileSize = values.fileSize, fileSize > 0 else {
            throw UploadError.invalidFile("\(fileURL.lastPathComponent) is not a readable image file.")
        }
        guard fileSize <= maximumBytes else {
            throw UploadError.invalidFile("\(fileURL.lastPathComponent) exceeds the 50 MiB limit.")
        }

        let fileExtension = fileURL.pathExtension.lowercased()
        guard let mimeType = mimeTypes[fileExtension] else {
            throw UploadError.invalidFile("\(fileURL.lastPathComponent) is not a supported image type.")
        }

        let token = try KeychainStore.uploadToken()
        let checksum = try sha256(fileURL: fileURL)
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        request.setValue(String(fileSize), forHTTPHeaderField: "Content-Length")
        request.setValue(mimeType, forHTTPHeaderField: "Content-Type")
        request.setValue(checksum, forHTTPHeaderField: "X-Content-SHA256")
        request.timeoutInterval = 120

        let (data, response) = try await URLSession.shared.upload(for: request, fromFile: fileURL)
        guard let httpResponse = response as? HTTPURLResponse else {
            throw UploadError.unexpectedResponse
        }
        guard httpResponse.statusCode == 200 || httpResponse.statusCode == 201 else {
            if let error = try? JSONDecoder().decode(ErrorResponse.self, from: data) {
                throw UploadError.server(error.error)
            }
            throw UploadError.server("Upload failed with HTTP \(httpResponse.statusCode).")
        }

        let result = try JSONDecoder().decode(UploadResponse.self, from: data)
        guard result.checksum == checksum else {
            throw UploadError.server("The server checksum did not match the local image.")
        }
        return result
    }

    static func isSupportedImage(_ url: URL) -> Bool {
        mimeTypes[url.pathExtension.lowercased()] != nil
    }

    private static func sha256(fileURL: URL) throws -> String {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }

        var hasher = SHA256()
        while true {
            let data = try handle.read(upToCount: 1024 * 1024) ?? Data()
            if data.isEmpty { break }
            hasher.update(data: data)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }
}
