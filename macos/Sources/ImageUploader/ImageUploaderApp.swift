import AppKit
import Combine
import SwiftUI

@main
struct ImageUploaderApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    init() {
        CommandLineUploader.runIfRequested()
    }

    var body: some Scene {
        Settings {
            EmptyView()
        }
    }
}

@MainActor
private final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let model = UploadModel()
    private var panel: NSPanel?
    private var statusItem: NSStatusItem?
    private var uploadObserver: AnyCancellable?

    func applicationDidFinishLaunching(_ notification: Notification) {
        createPanel()
        createStatusItem()
        observeUploadState()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }

    @objc private func togglePanel() {
        guard let panel else { return }
        if panel.isVisible {
            panel.orderOut(nil)
        } else {
            showPanel()
        }
    }

    private func createPanel() {
        let hostingView = NSHostingView(rootView: UploaderView(model: model))
        let contentSize = hostingView.fittingSize
        let panel = NSPanel(
            contentRect: NSRect(origin: .zero, size: contentSize),
            styleMask: [.titled, .closable, .fullSizeContentView, .utilityWindow, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.title = "Image Uploader"
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isMovableByWindowBackground = true
        panel.isFloatingPanel = true
        panel.becomesKeyOnlyIfNeeded = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.contentView = hostingView
        panel.delegate = self
        panel.setContentSize(contentSize)
        self.panel = panel
    }

    private func createStatusItem() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        guard let button = item.button else { return }
        button.image = statusImage(uploading: false)
        button.imagePosition = .imageOnly
        button.toolTip = "Image Uploader"
        button.target = self
        button.action = #selector(togglePanel)
        statusItem = item
    }

    private func observeUploadState() {
        uploadObserver = model.$isUploading
            .removeDuplicates()
            .sink { [weak self] uploading in
                self?.statusItem?.button?.image = self?.statusImage(uploading: uploading)
            }
    }

    private func showPanel() {
        guard let panel else { return }
        positionPanel(panel)
        panel.orderFrontRegardless()
    }

    private func positionPanel(_ panel: NSPanel) {
        guard let button = statusItem?.button,
              let buttonWindow = button.window,
              let screen = buttonWindow.screen
        else {
            panel.center()
            return
        }

        let buttonFrame = buttonWindow.convertToScreen(button.convert(button.bounds, to: nil))
        let visibleFrame = screen.visibleFrame
        let panelSize = panel.frame.size
        let preferredX = buttonFrame.midX - panelSize.width / 2
        let x = min(max(preferredX, visibleFrame.minX + 8), visibleFrame.maxX - panelSize.width - 8)
        let y = buttonFrame.minY - panelSize.height - 8
        panel.setFrameOrigin(NSPoint(x: x, y: max(y, visibleFrame.minY + 8)))
    }

    private func statusImage(uploading: Bool) -> NSImage? {
        NSImage(
            systemSymbolName: uploading ? "arrow.up.circle.fill" : "photo.badge.arrow.down",
            accessibilityDescription: uploading ? "Uploading image" : "Image Uploader"
        )
    }
}
