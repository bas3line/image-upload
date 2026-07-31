import SwiftUI

@main
struct ImageUploaderApp: App {
    @StateObject private var model = UploadModel()

    init() {
        CommandLineUploader.runIfRequested()
    }

    var body: some Scene {
        MenuBarExtra {
            UploaderView(model: model)
        } label: {
            Label("Image Uploader", systemImage: model.isUploading ? "arrow.up.circle.fill" : "photo.badge.arrow.down")
        }
        .menuBarExtraStyle(.window)
    }
}
