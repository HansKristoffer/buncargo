import AppKit
import Combine
import Foundation

/// Runs the menu's CLI commands. Owned by ``AppModel``, not a view: closing the
/// popover would deallocate a view's work mid-flight.
@MainActor
final class StopCoordinator: ObservableObject {
    /// Commands still running, so a second click does not start one twice.
    @Published private(set) var inFlight: Set<String> = []

    private unowned let store: RunStore

    init(store: RunStore) {
        self.store = store
    }

    private func key(_ run: Run, _ command: [String]) -> String {
        "\(run.id)#\(command.joined(separator: " "))"
    }

    /// Stop, no questions asked.
    ///
    /// Always `--force`: the CLI's gates (attached app, an app another terminal
    /// started, a whole run) are there for a terminal prompt, and a click here
    /// already said yes. Exit 2, no such target, is a registry simply behind.
    func request(run: Run, target: String?) {
        start(run, ["stop", target, "--force"].compactMap { $0 }, named: "stop", succeeding: [0, 2])
    }

    /// Boot the checkout's simulator and open its Expo app.
    func openSimulator(run: Run, app: String) {
        start(run, ["expo", "sim", app], named: "expo sim")
    }

    func isRunningTask(_ run: Run, _ task: String) -> Bool {
        inFlight.contains(key(run, ["run", task]))
    }

    func runTask(run: Run, task: String) {
        start(run, ["run", task], named: "run \(task)", scoped: false)
    }

    private func start(
        _ run: Run, _ command: [String], named name: String, scoped: Bool = true,
        succeeding: Set<Int32> = [0]
    ) {
        let token = key(run, command)
        guard inFlight.insert(token).inserted else { return }

        Task {
            let failure = await BuncargoCommand.run(
                run, command, scoped: scoped, succeeding: succeeding)
            inFlight.remove(token)
            if let failure {
                report(failure, title: "buncargo \(name) failed")
            } else {
                store.reload()
            }
        }
    }

    /// An alert, because it outlives the popover.
    private func report(_ message: String, title: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.alertStyle = .warning
        alert.addButton(withTitle: "OK")
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }
}
