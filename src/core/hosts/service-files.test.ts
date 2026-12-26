import { describe, expect, it } from "bun:test";
import { HOSTS_SERVICE_LOG } from "./paths";
import {
	buildLaunchdPlist,
	buildSystemdUnit,
	hostsServiceLogHint,
	LAUNCHD_LABEL,
} from "./service-files";

const user = {
	user: "kristoffer",
	uid: 501,
	gid: 20,
	home: "/Users/kristoffer",
};

describe("buildLaunchdPlist", () => {
	const plist = buildLaunchdPlist({
		program: "/opt/homebrew/bin/bun",
		args: ["/usr/local/libexec/buncargo/hostsd-1.2.3.js"],
		user,
	});

	it("installs a KeepAlive system daemon", () => {
		expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
		expect(plist).toContain("<key>RunAtLoad</key>");
		expect(plist).toContain("<key>KeepAlive</key>");
		expect(plist).toContain("<string>/opt/homebrew/bin/bun</string>");
		expect(plist).toContain(
			"<string>/usr/local/libexec/buncargo/hostsd-1.2.3.js</string>",
		);
	});

	it("injects the installing user", () => {
		expect(plist).toContain("<key>HOME</key>");
		expect(plist).toContain("<string>/Users/kristoffer</string>");
		expect(plist).toContain("<key>PATH</key>");
	});

	it("escapes XML in program paths", () => {
		const withAmp = buildLaunchdPlist({
			program: "/tmp/bun&runtime",
			args: ["hosts"],
			user,
		});
		expect(withAmp).toContain("<string>/tmp/bun&amp;runtime</string>");
		expect(withAmp).not.toContain("<string>/tmp/bun&runtime</string>");
	});
});

describe("buildSystemdUnit", () => {
	it("starts the daemon with the installing user's home", () => {
		const unit = buildSystemdUnit({
			program: "/usr/bin/bun",
			args: ["/usr/local/libexec/buncargo/hostsd-1.2.3.js"],
			user,
		});
		expect(unit).toContain(
			"ExecStart=/usr/bin/bun /usr/local/libexec/buncargo/hostsd-1.2.3.js",
		);
		expect(unit).toContain("Environment=HOME=/Users/kristoffer");
		expect(unit).toContain("Environment=PATH=/usr/bin:/bin:/usr/sbin:/sbin");
		expect(unit).toContain("Environment=SUDO_USER=kristoffer");
		expect(unit).toContain("Environment=SUDO_UID=501");
		expect(unit).toContain("Environment=SUDO_GID=20");
		expect(unit).toContain("Restart=on-failure");
	});

	it("writes the same log file launchd does", () => {
		const unit = buildSystemdUnit({
			program: "/usr/bin/bun",
			args: ["/usr/local/libexec/buncargo/hostsd-1.2.3.js"],
			user,
		});
		expect(unit).toContain(`StandardOutput=append:${HOSTS_SERVICE_LOG}`);
		expect(unit).toContain(`StandardError=append:${HOSTS_SERVICE_LOG}`);
	});

	it("quotes values the systemd way, not the shell way", () => {
		const unit = buildSystemdUnit({
			program: "/usr/bin/bun",
			args: ["/opt/my apps/bin.ts", "hosts"],
			user: { ...user, home: "/home/my user" },
		});
		expect(unit).toContain('"/opt/my apps/bin.ts"');
		expect(unit).toContain('Environment="HOME=/home/my user"');
		// The shell `'\''` idiom is taken literally by systemd.
		expect(unit).not.toContain("'\\''");
	});
});

describe("hostsServiceLogHint", () => {
	it("points macOS at the file launchd writes", () => {
		expect(hostsServiceLogHint("darwin")).toBe(HOSTS_SERVICE_LOG);
	});

	it("also offers journalctl on Linux", () => {
		const hint = hostsServiceLogHint("linux");
		expect(hint).toContain(HOSTS_SERVICE_LOG);
		expect(hint).toContain("journalctl -u buncargo-hosts.service");
	});
});
