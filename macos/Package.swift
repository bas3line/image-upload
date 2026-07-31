// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "ImageUploader",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "ImageUploader", targets: ["ImageUploader"]),
    ],
    targets: [
        .executableTarget(
            name: "ImageUploader",
            path: "Sources/ImageUploader"
        ),
    ],
    swiftLanguageModes: [.v5]
)
