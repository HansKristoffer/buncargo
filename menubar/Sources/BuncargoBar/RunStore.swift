import Combine
import Foundation

/// Watches `~/.buncargo/runs.json` and publishes what is running.
///
/// Watches the *directory*: writes rename a temp file, so a file watch would
/// hold an inode that never changes again. The timer notices a run whose
/// process died, which no filesystem event announces.
@MainActor
final class RunStore: ObservableObject {
    @Published private(set) var groups: [ProjectGroup] = []
    @Published private(set) var runCount = 0
    @Published private(set) var errorMessage: String?
    /// The registry moved past this build. Only the CLI can fix it.
    @Published private(set) var isOutdated = false

    private var source: DispatchSourceFileSystemObject?
    private var reloadWorkItem: DispatchWorkItem?
    private var announced: Set<String> = []
    /// The runs already up at launch are not news; only later arrivals notify.
    private var primed = false

    init() {
        reload()
        startWatching()
        Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.reload() }
        }
    }

    func reload() {
        do {
            let runs = try RunRegistry.load()
            groups = groupByProject(runs)
            runCount = runs.count
            errorMessage = nil
            isOutdated = false

            let started = Notifier.newlyStarted(runs: runs, announced: &announced)
            if primed { started.forEach(Notifier.runStarted) }
            primed = true
        } catch let error as UnsupportedRegistryVersion {
            // Nothing this build shows can be trusted once the schema moved,
            // so the stale rows go too.
            groups = []
            runCount = 0
            errorMessage = error.localizedDescription
            isOutdated = true
        } catch {
            // A half-written file is a transient state, not a reason to blank
            // the menu: keep showing the last good read and say what happened.
            errorMessage = error.localizedDescription
        }
    }

    private func startWatching() {
        let directory = RunRegistry.stateDirectory
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let descriptor = open(directory.path, O_EVTONLY)
        guard descriptor >= 0 else { return }

        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: descriptor,
            eventMask: [.write, .rename, .delete],
            queue: .main
        )
        source.setEventHandler { [weak self] in self?.scheduleReload() }
        source.resume()
        self.source = source
    }

    /// Coalesce the burst of events one atomic write produces (create temp,
    /// write, rename) into a single read.
    private func scheduleReload() {
        reloadWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            Task { @MainActor in self?.reload() }
        }
        reloadWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05, execute: work)
    }
}
