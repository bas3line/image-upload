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

private struct MultipartCreateRequest: Encodable {
    let checksum: String
    let contentType: String
    let size: Int
}

private struct MultipartCreateResponse: Decodable {
    let checksum: String
    let duplicate: Bool
    let key: String
    let partSize: Int
    let reservationId: String
    let uploadId: String
}

private struct DuplicateResponse: Decodable {
    let duplicate: Bool
}

private struct MultipartPart: Codable {
    let partNumber: Int
    let etag: String
}

private struct MultipartSessionRequest: Encodable {
    let checksum: String
    let reservationId: String
    let uploadId: String
}

private struct MultipartCompleteRequest: Encodable {
    let checksum: String
    let reservationId: String
    let uploadId: String
    let parts: [MultipartPart]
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
    typealias ProgressHandler = @Sendable (_ uploadedBytes: Int, _ totalBytes: Int) -> Void

    static let endpoint = URL(string: "https://image-upload.yshubham.com/v1/media")!
    static let maximumBytes = 5 * 1024 * 1024 * 1024
    static let multipartThreshold = 95 * 1024 * 1024

    private static let mimeTypes: [String: String] = [
        "avif": "image/avif",
        "bmp": "image/bmp",
        "gif": "image/gif",
        "heic": "image/heic",
        "heif": "image/heif",
        "jpe": "image/jpeg",
        "jpeg": "image/jpeg",
        "jpg": "image/jpeg",
        "m4v": "video/x-m4v",
        "mkv": "video/x-matroska",
        "mov": "video/quicktime",
        "mp4": "video/mp4",
        "png": "image/png",
        "qt": "video/quicktime",
        "tif": "image/tiff",
        "tiff": "image/tiff",
        "webm": "video/webm",
        "webp": "image/webp",
    ]

    static func upload(
        fileURL: URL,
        progress: ProgressHandler? = nil
    ) async throws -> UploadResponse {
        guard fileURL.isFileURL else {
            throw UploadError.invalidFile("Only local image and video files can be uploaded.")
        }

        let values = try fileURL.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
        guard values.isRegularFile == true, let fileSize = values.fileSize, fileSize > 0 else {
            throw UploadError.invalidFile("\(fileURL.lastPathComponent) is not a readable media file.")
        }
        guard fileSize <= maximumBytes else {
            throw UploadError.invalidFile("\(fileURL.lastPathComponent) exceeds the 5 GiB limit.")
        }

        guard let mimeType = resolvedMimeType(for: fileURL) else {
            throw UploadError.invalidFile("\(fileURL.lastPathComponent) is not a supported image or video type.")
        }

        let snapshotURL = try snapshot(fileURL: fileURL)
        defer { try? FileManager.default.removeItem(at: snapshotURL) }
        let snapshotValues = try snapshotURL.resourceValues(forKeys: [.fileSizeKey])
        guard snapshotValues.fileSize == fileSize else {
            throw UploadError.invalidFile("\(fileURL.lastPathComponent) changed while preparing the upload.")
        }

        let token = try KeychainStore.uploadToken()
        let checksum = try sha256(fileURL: snapshotURL)
        progress?(0, fileSize)
        if fileSize > multipartThreshold {
            return try await multipartUpload(
                fileURL: snapshotURL,
                fileSize: fileSize,
                mimeType: mimeType,
                checksum: checksum,
                token: token,
                progress: progress
            )
        }
        return try await singleUpload(
            fileURL: snapshotURL,
            fileSize: fileSize,
            mimeType: mimeType,
            checksum: checksum,
            token: token,
            progress: progress
        )
    }

    static func isSupportedMedia(_ url: URL) -> Bool {
        resolvedMimeType(for: url) != nil
    }

    static func isVideo(_ url: URL) -> Bool {
        resolvedMimeType(for: url)?.hasPrefix("video/") == true
    }

    private static func singleUpload(
        fileURL: URL,
        fileSize: Int,
        mimeType: String,
        checksum: String,
        token: String,
        progress: ProgressHandler?
    ) async throws -> UploadResponse {
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        authorize(&request, token: token)
        request.setValue(String(fileSize), forHTTPHeaderField: "Content-Length")
        request.setValue(mimeType, forHTTPHeaderField: "Content-Type")
        request.setValue(checksum, forHTTPHeaderField: "X-Content-SHA256")
        request.timeoutInterval = 300

        let delegate = ProgressDelegate(totalBytes: fileSize, progress: progress)
        let (data, response) = try await URLSession.shared.upload(
            for: request,
            fromFile: fileURL,
            delegate: delegate
        )
        let result = try decodeUpload(data: data, response: response)
        try validate(result: result, checksum: checksum)
        progress?(fileSize, fileSize)
        return result
    }

    private static func multipartUpload(
        fileURL: URL,
        fileSize: Int,
        mimeType: String,
        checksum: String,
        token: String,
        progress: ProgressHandler?
    ) async throws -> UploadResponse {
        var createRequest = URLRequest(url: endpoint.appending(path: "multipart/create"))
        createRequest.httpMethod = "POST"
        authorize(&createRequest, token: token)
        createRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
        createRequest.httpBody = try JSONEncoder().encode(
            MultipartCreateRequest(checksum: checksum, contentType: mimeType, size: fileSize)
        )
        createRequest.timeoutInterval = 120

        let (createData, createResponse) = try await URLSession.shared.data(for: createRequest)
        try requireSuccess(data: createData, response: createResponse, expected: [200, 201])
        if try JSONDecoder().decode(DuplicateResponse.self, from: createData).duplicate {
            let result = try JSONDecoder().decode(UploadResponse.self, from: createData)
            try validate(result: result, checksum: checksum)
            progress?(fileSize, fileSize)
            return result
        }
        let session = try JSONDecoder().decode(MultipartCreateResponse.self, from: createData)

        do {
            let parts = try await uploadParts(
                fileURL: fileURL,
                fileSize: fileSize,
                session: session,
                token: token,
                progress: progress
            )
            var completeRequest = URLRequest(url: endpoint.appending(path: "multipart/complete"))
            completeRequest.httpMethod = "POST"
            authorize(&completeRequest, token: token)
            completeRequest.setValue("application/json", forHTTPHeaderField: "Content-Type")
            completeRequest.httpBody = try JSONEncoder().encode(
                MultipartCompleteRequest(
                    checksum: checksum,
                    reservationId: session.reservationId,
                    uploadId: session.uploadId,
                    parts: parts
                )
            )
            completeRequest.timeoutInterval = 300
            let (data, response) = try await URLSession.shared.data(for: completeRequest)
            let result = try decodeUpload(data: data, response: response)
            try validate(result: result, checksum: checksum)
            return result
        } catch {
            try? await abortMultipart(session: session, token: token)
            throw error
        }
    }

    private static func uploadParts(
        fileURL: URL,
        fileSize: Int,
        session: MultipartCreateResponse,
        token: String,
        progress: ProgressHandler?
    ) async throws -> [MultipartPart] {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }

        let expectedParts = Int(ceil(Double(fileSize) / Double(session.partSize)))
        var parts: [MultipartPart] = []
        parts.reserveCapacity(expectedParts)

        for partNumber in 1...expectedParts {
            let data = try handle.read(upToCount: session.partSize) ?? Data()
            guard !data.isEmpty else {
                throw UploadError.invalidFile("The media file ended before all multipart chunks were read.")
            }
            parts.append(
                try await uploadPartWithRetry(
                    data: data,
                    partNumber: partNumber,
                    session: session,
                    token: token
                )
            )
            progress?(min(partNumber * session.partSize, fileSize), fileSize)
        }
        return parts
    }

    private static func uploadPartWithRetry(
        data: Data,
        partNumber: Int,
        session: MultipartCreateResponse,
        token: String
    ) async throws -> MultipartPart {
        var lastError: Error = UploadError.unexpectedResponse
        for attempt in 1...3 {
            do {
                var components = URLComponents(
                    url: endpoint.appending(path: "multipart/part"),
                    resolvingAgainstBaseURL: false
                )!
                components.queryItems = [
                    URLQueryItem(name: "checksum", value: session.checksum),
                    URLQueryItem(name: "reservationId", value: session.reservationId),
                    URLQueryItem(name: "uploadId", value: session.uploadId),
                    URLQueryItem(name: "partNumber", value: String(partNumber)),
                ]
                var request = URLRequest(url: components.url!)
                request.httpMethod = "PUT"
                authorize(&request, token: token)
                request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
                request.setValue(String(data.count), forHTTPHeaderField: "Content-Length")
                request.setValue(SHA256.hash(data: data).hexString, forHTTPHeaderField: "X-Part-SHA256")
                request.timeoutInterval = 300
                let (responseData, response) = try await URLSession.shared.upload(for: request, from: data)
                try requireSuccess(data: responseData, response: response, expected: [200])
                return try JSONDecoder().decode(MultipartPart.self, from: responseData)
            } catch {
                lastError = error
                if attempt < 3 {
                    try await Task.sleep(nanoseconds: UInt64(attempt) * 1_000_000_000)
                }
            }
        }
        throw lastError
    }

    private static func abortMultipart(session: MultipartCreateResponse, token: String) async throws {
        var request = URLRequest(url: endpoint.appending(path: "multipart/abort"))
        request.httpMethod = "POST"
        authorize(&request, token: token)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(
            MultipartSessionRequest(
                checksum: session.checksum,
                reservationId: session.reservationId,
                uploadId: session.uploadId
            )
        )
        request.timeoutInterval = 120
        let (_, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 204 else {
            throw UploadError.unexpectedResponse
        }
    }

    private static func authorize(_ request: inout URLRequest, token: String) {
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }

    private static func decodeUpload(data: Data, response: URLResponse) throws -> UploadResponse {
        try requireSuccess(data: data, response: response, expected: [200, 201])
        return try JSONDecoder().decode(UploadResponse.self, from: data)
    }

    private static func requireSuccess(data: Data, response: URLResponse, expected: Set<Int>) throws {
        guard let httpResponse = response as? HTTPURLResponse else {
            throw UploadError.unexpectedResponse
        }
        guard expected.contains(httpResponse.statusCode) else {
            if let error = try? JSONDecoder().decode(ErrorResponse.self, from: data) {
                throw UploadError.server(error.error)
            }
            throw UploadError.server("Upload failed with HTTP \(httpResponse.statusCode).")
        }
    }

    private static func validate(result: UploadResponse, checksum: String) throws {
        guard result.checksum == checksum else {
            throw UploadError.server("The server checksum did not match the local media file.")
        }
    }

    static func resolvedMimeType(for fileURL: URL) -> String? {
        if let mimeType = mimeTypes[fileURL.pathExtension.lowercased()] {
            return mimeType
        }
        guard let contentType = try? fileURL.resourceValues(forKeys: [.contentTypeKey]).contentType,
              let mimeType = contentType.preferredMIMEType,
              mimeTypes.values.contains(mimeType)
        else {
            return nil
        }
        return mimeType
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

    private static func snapshot(fileURL: URL) throws -> URL {
        let fileManager = FileManager.default
        let directory = fileManager.temporaryDirectory
            .appendingPathComponent("ImageUploaderSnapshots", isDirectory: true)
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)

        if let staleSnapshots = try? fileManager.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.contentModificationDateKey]
        ) {
            let staleBefore = Date().addingTimeInterval(-24 * 60 * 60)
            for snapshot in staleSnapshots {
                let modified = try? snapshot.resourceValues(forKeys: [.contentModificationDateKey])
                    .contentModificationDate
                if let modified, modified < staleBefore {
                    try? fileManager.removeItem(at: snapshot)
                }
            }
        }

        let pathExtension = fileURL.pathExtension
        let filename = pathExtension.isEmpty
            ? UUID().uuidString
            : "\(UUID().uuidString).\(pathExtension)"
        let snapshotURL = directory.appendingPathComponent(filename)
        try fileManager.copyItem(at: fileURL, to: snapshotURL)
        return snapshotURL
    }

    private final class ProgressDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
        private let totalBytes: Int
        private let progress: ProgressHandler?

        init(totalBytes: Int, progress: ProgressHandler?) {
            self.totalBytes = totalBytes
            self.progress = progress
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            didSendBodyData bytesSent: Int64,
            totalBytesSent: Int64,
            totalBytesExpectedToSend: Int64
        ) {
            let expected = totalBytesExpectedToSend > 0
                ? min(Int(totalBytesExpectedToSend), totalBytes)
                : totalBytes
            progress?(min(Int(totalBytesSent), expected), expected)
        }
    }
}

private extension SHA256.Digest {
    var hexString: String {
        map { String(format: "%02x", $0) }.joined()
    }
}
