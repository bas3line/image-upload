import AppKit
import Darwin
import Foundation

enum CommandLineUploader {
    private static let secretsStoreID = "d03e38888b3541fa96bf550d9f40b129"
    private static let uploadSecretID = "58011ddab9c94aaca685dd4006a853a1"

    static func runIfRequested() {
        let arguments = Array(CommandLine.arguments.dropFirst())
        if arguments.first == "--sync-secret" {
            let workerDirectory = arguments.dropFirst().first
            runSecretSync(workerDirectory: workerDirectory)
            return
        }
        if arguments.first == "--rotate-secret" {
            let workerDirectory = arguments.dropFirst().first
            runSecretRotation(workerDirectory: workerDirectory)
            return
        }
        if arguments.first == "--self-test-media-inputs" {
            runMediaInputSelfTest()
        }
        guard arguments.first == "--upload" else { return }

        let paths = Array(arguments.dropFirst())
        guard !paths.isEmpty else {
            write("Usage: ImageUploader --upload <image> [image ...]\n", to: .standardError)
            exit(EXIT_FAILURE)
        }

        Task {
            var failed = false
            for path in paths {
                do {
                    let result = try await UploadService.upload(
                        fileURL: URL(fileURLWithPath: path).standardizedFileURL
                    )
                    write(result.url.absoluteString + "\n", to: .standardOutput)
                } catch {
                    failed = true
                    write("\(path): \(error.localizedDescription)\n", to: .standardError)
                }
            }
            exit(failed ? EXIT_FAILURE : EXIT_SUCCESS)
        }
    }

    private static func runMediaInputSelfTest() -> Never {
        let screenshot = URL(fileURLWithPath: "/tmp/Screenshot 2026-07-31 at 8.10.43 AM.PNG")
        let video = URL(fileURLWithPath: "/tmp/demo.mp4")
        let decoded = DroppedFileLoader.decode(screenshot.dataRepresentation as NSData)
        let pasteboard = NSPasteboard(name: NSPasteboard.Name("ImageUploaderSelfTest"))
        pasteboard.clearContents()
        pasteboard.setData(Data([0x89, 0x50, 0x4e, 0x47]), forType: .png)
        let clipboardInput = try? ClipboardMediaLoader.load(from: pasteboard)
        defer {
            for url in clipboardInput?.temporaryURLs ?? [] {
                try? FileManager.default.removeItem(at: url)
            }
        }
        let passed =
            UploadService.resolvedMimeType(for: screenshot) == "image/png" &&
            UploadService.isSupportedMedia(screenshot) &&
            UploadService.isVideo(video) &&
            decoded == screenshot &&
            clipboardInput?.urls.first?.pathExtension == "png" &&
            clipboardInput?.temporaryURLs.count == 1
        write(
            passed ? "Media input checks passed.\n" : "Media input checks failed.\n",
            to: passed ? .standardOutput : .standardError
        )
        exit(passed ? EXIT_SUCCESS : EXIT_FAILURE)
    }

    private static func runSecretSync(workerDirectory: String?) {
        guard let workerDirectory, !workerDirectory.isEmpty else {
            write("Usage: ImageUploader --sync-secret <worker-directory>\n", to: .standardError)
            exit(EXIT_FAILURE)
        }

        do {
            let token = try KeychainStore.uploadToken()
            exit(try synchronize(token: token, workerDirectory: workerDirectory))
        } catch {
            write("Could not synchronize the upload credential: \(error.localizedDescription)\n", to: .standardError)
            exit(EXIT_FAILURE)
        }
    }

    private static func runSecretRotation(workerDirectory: String?) {
        guard let workerDirectory, !workerDirectory.isEmpty else {
            write("Usage: ImageUploader --rotate-secret <worker-directory>\n", to: .standardError)
            exit(EXIT_FAILURE)
        }

        do {
            let previousToken = try KeychainStore.uploadToken()
            let token = try KeychainStore.generateUploadToken()
            let status = try synchronize(token: token, workerDirectory: workerDirectory)
            guard status == EXIT_SUCCESS else { exit(status) }
            do {
                try KeychainStore.storeUploadToken(token)
            } catch {
                _ = try? synchronize(token: previousToken, workerDirectory: workerDirectory)
                throw error
            }
            exit(EXIT_SUCCESS)
        } catch {
            write("Could not rotate the upload credential: \(error.localizedDescription)\n", to: .standardError)
            exit(EXIT_FAILURE)
        }
    }

    private static func synchronize(token: String, workerDirectory: String) throws -> Int32 {
        let process = Process()
        let input = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = [
            "npx", "wrangler", "secrets-store", "secret", "update", secretsStoreID,
            "--secret-id", uploadSecretID, "--scopes", "workers", "--remote",
        ]
        process.currentDirectoryURL = URL(fileURLWithPath: workerDirectory, isDirectory: true)
        process.standardInput = input
        try process.run()
        // In a non-interactive process Wrangler accepts its default confirmation, then reads the value from stdin.
        input.fileHandleForWriting.write(Data((token + "\n").utf8))
        try input.fileHandleForWriting.close()
        process.waitUntilExit()
        return process.terminationStatus
    }

    private static func write(_ value: String, to handle: FileHandle) {
        if let data = value.data(using: .utf8) {
            try? handle.write(contentsOf: data)
        }
    }
}
