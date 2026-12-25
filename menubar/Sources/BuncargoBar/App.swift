import AppKit
import SwiftUI

@main
enum BuncargoBarMain {
    static func main() {
        // `--status` is the troubleshooting path: it answers "can the app see
        // my runs?" without the UI, which is the first question when the menu
        // looks empty and `buncargo runs` does not.
        if CommandLine.arguments.contains("--status") {
            printStatus()
            return
        }
        BuncargoBarApp.main()
    }

    static func printStatus() {
        do {
            let runs = try RunRegistry.load()
            print("OK registry v\(RunRegistry.supportedVersion) (\(RunRegistry.url.path))")
            if runs.isEmpty {
                print("OK no active runs")
                exit(0)
            }
            for run in runs {
                let apps = run.apps
                    .map { "\($0.name)=\($0.status.rawValue)" }
                    .joined(separator: " ")
                let tasks = (run.tasks ?? []).map(\.name).joined(separator: ",")
                let details = (run.details ?? []).count
                let leases = run.apps.compactMap(\.exclusive).count
                print("OK \(run.projectPrefix)/\(run.title) pid=\(run.pid) \(apps)\(tasks.isEmpty ? "" : " tasks=\(tasks)") details=\(details) leases=\(leases)")
            }
            exit(0)
        } catch {
            FileHandle.standardError.write(
                Data("ERROR: \(error.localizedDescription)\n".utf8)
            )
            exit(1)
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        Notifier.configure()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        false
    }
}

struct BuncargoBarApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var model = AppModel()

    var body: some Scene {
        MenuBarExtra {
            MenuContentView(
                store: model.store, stopper: model.stopper, tailnet: model.tailnet, remote: model.remote)
        } label: {
            MenuBarLabel(store: model.store)
        }
        .menuBarExtraStyle(.window)
    }
}

/// Owns what has to outlive the popover, whose view is recreated on every open.
@MainActor
final class AppModel: ObservableObject {
    let store: RunStore
    let stopper: StopCoordinator
    let remote = ConnectionStore()
    let tailnet = TailnetStore()

    init() {
        let store = RunStore()
        self.store = store
        self.stopper = StopCoordinator(store: store)
    }
}

private struct MenuBarLabel: View {
    @ObservedObject var store: RunStore

    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: "shippingbox")
            if store.runCount > 0 {
                Text("\(store.runCount)").monospacedDigit()
            }
        }
    }
}

struct MenuContentView: View {
    @ObservedObject var store: RunStore
    let stopper: StopCoordinator
    @ObservedObject var tailnet: TailnetStore
    @ObservedObject var remote: ConnectionStore

    var body: some View {
        MenuContentLayout {
            VStack(alignment: .leading, spacing: 0) {
                if store.groups.isEmpty {
                    // A registry this build cannot read is not "nothing running":
                    // say so, and say what fixes it, or the user debugs `dev`.
                    VStack(alignment: .leading, spacing: 4) {
                        Text(store.errorMessage ?? "No buncargo environments running")
                            .font(.system(size: 12))
                            .foregroundStyle(store.errorMessage == nil ? .secondary : .primary)
                        if store.isOutdated {
                            Text("Run `buncargo bar update` to catch up.")
                                .font(.system(size: 11))
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(14)
                } else {
                    ForEach(store.groups) { group in
                        ProjectHeading(name: group.name)

                        ForEach(group.runs) { run in
                            RunRow(run: run, stopper: stopper)
                        }
                    }
                }

                TailnetMachinesView(store: tailnet)

                Divider().padding(.top, 8)
                RemoteMachinesView(store: remote)

                Divider().padding(.top, 8)

                HStack {
                    Button("Refresh") {
                        store.reload()
                        tailnet.refresh(force: true)
                        remote.refresh(force: true)
                    }
                    .buttonStyle(.link)
                    .font(.system(size: 11))
                    Spacer()
                    Button("Quit") { NSApp.terminate(nil) }
                        .buttonStyle(.link)
                        .font(.system(size: 11))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
        }
        .onAppear {
            tailnet.setPolling(true)
            remote.setPolling(true)
        }
        .onDisappear {
            tailnet.setPolling(false)
            remote.setPolling(false)
        }
    }
}

/// Report the menu's height during layout, before MenuBarExtra sizes its window.
struct MenuContentLayout<Content: View>: View {
    @ViewBuilder var content: () -> Content

    var body: some View {
        ViewThatFits(in: .vertical) {
            content()
            ScrollView { content() }
        }
        .frame(width: 320)
        .frame(maxHeight: 620)
        // A short menu uses its intrinsic height; only overflow needs a scroll view.
        // Avoid measuring into @State after opening: the window can keep that old size.
        .fixedSize(horizontal: false, vertical: true)
        .background(GeometryReader { WindowHeightFitter(height: $0.size.height) })
    }
}

/// MenuBarExtra sizes its window when the menu opens and does not shrink it
/// when the content does (a notice clearing, a run stopping, discovery
/// finishing). The content then sits at the bottom of a window that is too
/// tall, under an empty band. Follow the content instead, keeping the top edge
/// under the status item.
struct WindowHeightFitter: NSViewRepresentable {
    let height: CGFloat

    func makeNSView(context: Context) -> FitterView { FitterView() }

    func updateNSView(_ view: FitterView, context: Context) {
        view.height = height
        // Not during SwiftUI's layout pass: the window resize re-enters it.
        DispatchQueue.main.async { view.fit() }
    }

    final class FitterView: NSView {
        var height: CGFloat = 0

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            fit()
        }

        func fit() {
            guard let window, height > 0 else { return }
            let content = window.contentRect(forFrameRect: window.frame)
            guard abs(content.height - height) > 0.5 else { return }
            let resized = NSRect(
                x: content.minX, y: content.maxY - height, width: content.width, height: height
            )
            window.setFrame(window.frameRect(forContentRect: resized), display: true)
        }
    }
}
