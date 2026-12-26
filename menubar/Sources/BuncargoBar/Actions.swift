import AppKit
import Foundation

/// Everything the menu does to the world outside the app.
enum Actions {
    static func open(_ urlString: String) {
        guard let url = URL(string: urlString) else { return }
        NSWorkspace.shared.open(url)
    }

    static func copy(_ value: String) {
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.setString(value, forType: .string)
    }

    static func revealInFinder(_ path: String) {
        NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: path)
    }

    /// Is TablePlus installed? The button is hidden when it is not, rather than
    /// opening a URL nothing handles.
    static let hasTablePlus: Bool = {
        NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.tinyapp.TablePlus") != nil
    }()

    /// Which URL to open for a service. The named `https://` host lands on our
    /// own proxy's 404 until the hosts daemon serves it.
    static func preferredURL(named: String?, loopback: String?, hostsActive: Bool) -> String {
        (hostsActive ? named : loopback) ?? ""
    }
}

/// Re-invoking the buncargo that owns a run.
///
/// The app never signals a process, talks to Docker or drives `simctl` itself:
/// it runs the exact buncargo that started the run, recorded in the registry
/// entry, so a worktree on a different version acts with its own build.
enum BuncargoCommand {
    /// Nil on success; otherwise the tail of what the command printed to stderr.
    ///
    /// `scoped` appends `--root`/`--run`, which name the run for commands that
    /// act on one (`stop`, `expo sim`). A command that only needs the checkout gets
    /// it from the working directory instead.
    static func run(
        _ run: Run, _ command: [String], scoped: Bool, succeeding: Set<Int32>
    ) async -> String? {
        var arguments: [String] = []
        if let script = run.cli.script { arguments.append(script) }
        arguments.append(contentsOf: command)
        if scoped {
            arguments.append(contentsOf: ["--root", run.root, "--run", run.sessionId])
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: run.cli.program)
        process.arguments = arguments
        process.currentDirectoryURL = URL(fileURLWithPath: run.root)
        // Non-interactive: the app has already asked whatever needed asking, and
        // a CLI prompt with no terminal attached would hang the task.
        process.standardInput = FileHandle.nullDevice
        let errorPipe = Pipe()
        process.standardError = errorPipe
        // Discarded rather than piped: nothing reads it, and a task that prints
        // more than a pipe buffers would block on its next write forever.
        process.standardOutput = FileHandle.nullDevice

        do {
            try process.run()
        } catch {
            return error.localizedDescription
        }

        let stderr = errorPipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        if succeeding.contains(process.terminationStatus) { return nil }

        let tail = String(decoding: stderr, as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(separator: "\n").suffix(15).joined(separator: "\n")
        return tail.isEmpty
            ? "buncargo \(command.joined(separator: " ")) exited with code \(process.terminationStatus)" : tail
    }
}
