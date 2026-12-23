import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	ACCESS_MAX_ROTATIONS,
	BACKEND_MAX_ROTATIONS,
	DEFAULT_WEEKLY_INTERVAL_MS,
	ERROR_MAX_ROTATIONS,
	rotateLogs,
	signalNginxReopen,
} from "../lib/logrotate.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const withTmpDir = async (fn) => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "npm-logrotate-test-"));
	try {
		return await fn(tmpDir);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
};

const silentLogger = {
	info: () => {},
	warn: () => {},
	error: () => {},
};

const gunzipText = (gzPath) => {
	const raw = fs.readFileSync(gzPath);
	return Buffer.from(Bun.gunzipSync(raw)).toString("utf8");
};

const setMtimeMs = (filePath, timeMs) => {
	const sec = timeMs / 1000;
	fs.utimesSync(filePath, sec, sec);
};

describe("native logrotate", () => {
	it("handles missing directory, empty directory, and empty log files (missingok, notifempty)", async () => {
		await withTmpDir(async (tmpDir) => {
			let reloadCalls = 0;
			const signalNginx = () => {
				reloadCalls++;
				return true;
			};

			// Missing directory
			const missingResult = await rotateLogs({
				logsDir: path.join(tmpDir, "does-not-exist"),
				signalNginx,
				logger: silentLogger,
			});
			assert.deepEqual(missingResult, { rotated: [], nginxReloaded: false });
			assert.equal(reloadCalls, 0);

			// Empty directory
			const emptyResult = await rotateLogs({
				logsDir: tmpDir,
				signalNginx,
				logger: silentLogger,
			});
			assert.deepEqual(emptyResult, { rotated: [], nginxReloaded: false });
			assert.equal(reloadCalls, 0);

			// Empty log files (even with old mtimes) should not rotate
			const now = Date.now();
			const oldMs = now - 10 * DAY_MS;
			const accessLog = path.join(tmpDir, "proxy-host-1_access.log");
			const errorLog = path.join(tmpDir, "proxy-host-1_error.log");
			const backendLog = path.join(tmpDir, "backend.log");
			fs.writeFileSync(accessLog, "");
			fs.writeFileSync(errorLog, "");
			fs.writeFileSync(backendLog, "");
			setMtimeMs(accessLog, oldMs);
			setMtimeMs(errorLog, oldMs);

			const emptyFilesResult = await rotateLogs({
				logsDir: tmpDir,
				now,
				backendMaxBytes: 16,
				signalNginx,
				logger: silentLogger,
			});
			assert.deepEqual(emptyFilesResult, { rotated: [], nginxReloaded: false });
			assert.equal(reloadCalls, 0);
			assert.equal(fs.existsSync(`${accessLog}.1.gz`), false);
			assert.equal(fs.existsSync(`${errorLog}.1.gz`), false);
			assert.equal(fs.existsSync(`${backendLog}.1.gz`), false);
		});
	});

	it("respects weekly rotation timing and prevents over-rotation across restarts", async () => {
		await withTmpDir(async (tmpDir) => {
			let reloadCalls = 0;
			const signalNginx = () => {
				reloadCalls++;
				return true;
			};

			const t0 = 1_700_000_000_000;
			const accessLog = path.join(tmpDir, "proxy-host-1_access.log");
			const subDir = path.join(tmpDir, "custom");
			fs.mkdirSync(subDir);
			const subErrorLog = path.join(subDir, "error.log");
			const unrelatedLog = path.join(tmpDir, "other.log");

			fs.writeFileSync(accessLog, "line 1\n");
			fs.writeFileSync(subErrorLog, "err 1\n");
			fs.writeFileSync(unrelatedLog, "ignore me\n");
			setMtimeMs(accessLog, t0);
			setMtimeMs(subErrorLog, t0);
			setMtimeMs(unrelatedLog, t0 - 14 * DAY_MS);

			// First run at t0 records baseline without rotating
			const r0 = await rotateLogs({ logsDir: tmpDir, now: t0, signalNginx, logger: silentLogger });
			assert.deepEqual(r0, { rotated: [], nginxReloaded: false });
			assert.equal(reloadCalls, 0);
			assert.equal(fs.existsSync(path.join(tmpDir, ".logrotate-state.json")), true);

			// Restart 6 days later: still under 7 days, must not rotate
			const t6 = t0 + 6 * DAY_MS;
			fs.appendFileSync(accessLog, "line 2\n");
			setMtimeMs(accessLog, t6);
			const r6 = await rotateLogs({ logsDir: tmpDir, now: t6, signalNginx, logger: silentLogger });
			assert.deepEqual(r6, { rotated: [], nginxReloaded: false });
			assert.equal(reloadCalls, 0);

			// At 7 days, active log has a fresh mtime, yet state says 7 days elapsed -> rotates once
			const t7 = t0 + DEFAULT_WEEKLY_INTERVAL_MS;
			fs.appendFileSync(accessLog, "line 3\n");
			setMtimeMs(accessLog, t7);
			setMtimeMs(subErrorLog, t7);

			const r7 = await rotateLogs({ logsDir: tmpDir, now: t7, signalNginx, logger: silentLogger });
			assert.equal(r7.rotated.length, 2);
			assert.equal(r7.nginxReloaded, true);
			assert.equal(reloadCalls, 1);

			// Rotated files are recreated empty with mode 0644, archives contain compressed content
			assert.equal(fs.readFileSync(accessLog, "utf8"), "");
			assert.equal(fs.statSync(accessLog).mode & 0o777, 0o644);
			assert.equal(gunzipText(`${accessLog}.1.gz`), "line 1\nline 2\nline 3\n");

			assert.equal(fs.readFileSync(subErrorLog, "utf8"), "");
			assert.equal(fs.statSync(subErrorLog).mode & 0o777, 0o644);
			assert.equal(gunzipText(`${subErrorLog}.1.gz`), "err 1\n");

			// Unrelated log was untouched
			assert.equal(fs.readFileSync(unrelatedLog, "utf8"), "ignore me\n");
			assert.equal(fs.existsSync(`${unrelatedLog}.1.gz`), false);

			// Immediate restart after rotation does not rotate again even when new lines arrive
			fs.writeFileSync(accessLog, "line 4\n");
			const r7b = await rotateLogs({ logsDir: tmpDir, now: t7 + 1000, signalNginx, logger: silentLogger });
			assert.deepEqual(r7b, { rotated: [], nginxReloaded: false });
			assert.equal(reloadCalls, 1);
		});
	});

	it("rotates immediately when a pre-existing log file mtime is already >= 7 days old", async () => {
		await withTmpDir(async (tmpDir) => {
			const now = 1_700_000_000_000;
			const accessLog = path.join(tmpDir, "fallback_access.log");
			fs.writeFileSync(accessLog, "old access entry\n");
			setMtimeMs(accessLog, now - 8 * DAY_MS);

			let reloadCalls = 0;
			const res = await rotateLogs({
				logsDir: tmpDir,
				now,
				signalNginx: () => {
					reloadCalls++;
					return true;
				},
				logger: silentLogger,
			});

			assert.deepEqual(res.rotated, [accessLog]);
			assert.equal(res.nginxReloaded, true);
			assert.equal(reloadCalls, 1);
			assert.equal(gunzipText(`${accessLog}.1.gz`), "old access entry\n");
		});
	});

	it("shifts generations and enforces retention caps (4 access, 10 error, 5 backend)", async () => {
		await withTmpDir(async (tmpDir) => {
			const accessLog = path.join(tmpDir, "proxy-host-1_access.log");
			const errorLog = path.join(tmpDir, "proxy-host-1_error.log");
			const backendLog = path.join(tmpDir, "backend.log");

			let now = 1_700_000_000_000;
			const totalRounds = 12;

			for (let round = 1; round <= totalRounds; round++) {
				now += DEFAULT_WEEKLY_INTERVAL_MS;
				fs.writeFileSync(accessLog, `access-round-${round}\n`);
				fs.writeFileSync(errorLog, `error-round-${round}\n`);
				fs.writeFileSync(backendLog, `backend-round-${round}-${"x".repeat(64)}\n`);
				if (round === 1) {
					setMtimeMs(accessLog, now - DEFAULT_WEEKLY_INTERVAL_MS);
					setMtimeMs(errorLog, now - DEFAULT_WEEKLY_INTERVAL_MS);
				}

				await rotateLogs({
					logsDir: tmpDir,
					now,
					backendMaxBytes: 32,
					signalNginx: () => true,
					logger: silentLogger,
				});
			}

			// Access logs keep 4 generations: .1.gz (round 12) .. .4.gz (round 9)
			for (let i = 1; i <= ACCESS_MAX_ROTATIONS; i++) {
				assert.equal(gunzipText(`${accessLog}.${i}.gz`), `access-round-${totalRounds - i + 1}\n`);
			}
			assert.equal(fs.existsSync(`${accessLog}.${ACCESS_MAX_ROTATIONS + 1}.gz`), false);

			// Error logs keep 10 generations: .1.gz (round 12) .. .10.gz (round 3)
			for (let i = 1; i <= ERROR_MAX_ROTATIONS; i++) {
				assert.equal(gunzipText(`${errorLog}.${i}.gz`), `error-round-${totalRounds - i + 1}\n`);
			}
			assert.equal(fs.existsSync(`${errorLog}.${ERROR_MAX_ROTATIONS + 1}.gz`), false);

			// Backend logs keep 5 generations: .1.gz (round 12) .. .5.gz (round 8)
			for (let i = 1; i <= BACKEND_MAX_ROTATIONS; i++) {
				assert.equal(
					gunzipText(`${backendLog}.${i}.gz`),
					`backend-round-${totalRounds - i + 1}-${"x".repeat(64)}\n`,
				);
			}
			assert.equal(fs.existsSync(`${backendLog}.${BACKEND_MAX_ROTATIONS + 1}.gz`), false);
		});
	});

	it("uses size-based copytruncate for backend.log without signalling nginx or breaking append streams", async () => {
		await withTmpDir(async (tmpDir) => {
			const backendLog = path.join(tmpDir, "backend.log");
			let reloadCalls = 0;
			const signalNginx = () => {
				reloadCalls++;
				return true;
			};

			// Open an append WriteStream just like backend/logger.js does
			const stream = fs.createWriteStream(backendLog, { flags: "a" });
			const writeLine = (line) =>
				new Promise((resolve, reject) => {
					stream.write(line, (err) => (err ? reject(err) : resolve()));
				});

			try {
				await writeLine("short line\n");
				const beforeIno = fs.statSync(backendLog).ino;

				// Below threshold: should skip
				const skipped = await rotateLogs({
					logsDir: tmpDir,
					backendMaxBytes: 1024,
					signalNginx,
					logger: silentLogger,
				});
				assert.deepEqual(skipped, { rotated: [], nginxReloaded: false });
				assert.equal(fs.existsSync(`${backendLog}.1.gz`), false);

				// Exceed threshold: copytruncate compresses full content and truncates original to 0 bytes
				const bigPayload = `${"A".repeat(2048)}\n`;
				await writeLine(bigPayload);
				const rotated = await rotateLogs({
					logsDir: tmpDir,
					backendMaxBytes: 1024,
					signalNginx,
					logger: silentLogger,
				});

				assert.deepEqual(rotated, { rotated: [backendLog], nginxReloaded: false });
				assert.equal(reloadCalls, 0);
				assert.equal(fs.statSync(backendLog).size, 0);
				assert.equal(fs.statSync(backendLog).ino, beforeIno);
				assert.equal(gunzipText(`${backendLog}.1.gz`), `short line\n${bigPayload}`);

				// Subsequent writes on the open append stream land cleanly at offset 0
				await writeLine("after truncate\n");
				assert.equal(fs.readFileSync(backendLog, "utf8"), "after truncate\n");
			} finally {
				await new Promise((resolve) => stream.end(resolve));
			}
		});
	});

	it("skips symlinked log files and symlinked subdirectories and invokes SIGUSR1 once (sharedscripts)", async () => {
		await withTmpDir(async (tmpDir) => {
			const outsideDir = path.join(tmpDir, "outside");
			const logsDir = path.join(tmpDir, "logs");
			fs.mkdirSync(outsideDir);
			fs.mkdirSync(logsDir);

			const now = 1_700_000_000_000;
			const oldMs = now - 10 * DAY_MS;

			// Sensitive target files outside logsDir
			const outsideSecret = path.join(outsideDir, "secret.txt");
			const outsideBackend = path.join(outsideDir, "backend-secret.txt");
			const outsideSubDir = path.join(outsideDir, "linked-sub");
			fs.mkdirSync(outsideSubDir);
			const outsideSubAccess = path.join(outsideSubDir, "access.log");

			fs.writeFileSync(outsideSecret, "do not touch\n");
			fs.writeFileSync(outsideBackend, `${"S".repeat(256)}\n`);
			fs.writeFileSync(outsideSubAccess, "sub do not touch\n");
			setMtimeMs(outsideSecret, oldMs);
			setMtimeMs(outsideSubAccess, oldMs);

			// Symlinks placed inside logsDir
			fs.symlinkSync(outsideSecret, path.join(logsDir, "evil_access.log"));
			fs.symlinkSync(outsideBackend, path.join(logsDir, "backend.log"));
			fs.symlinkSync(outsideSubDir, path.join(logsDir, "linked"));

			// Real nginx access + error logs (including subdirectory) that SHOULD rotate together
			const realAccess = path.join(logsDir, "proxy-host-1_access.log");
			const realError = path.join(logsDir, "proxy-host-1_error.log");
			const realSubDir = path.join(logsDir, "host2");
			fs.mkdirSync(realSubDir);
			const realSubAccess = path.join(realSubDir, "access.log");
			const realSubError = path.join(realSubDir, "error.log");

			for (const file of [realAccess, realError, realSubAccess, realSubError]) {
				fs.writeFileSync(file, `data for ${path.basename(file)}\n`);
				setMtimeMs(file, oldMs);
			}

			let reloadCalls = 0;
			const res = await rotateLogs({
				logsDir,
				now,
				backendMaxBytes: 16,
				signalNginx: () => {
					reloadCalls++;
					return true;
				},
				logger: silentLogger,
			});

			// Exactly 4 real nginx logs rotated, and SIGUSR1 fired exactly once
			assert.equal(res.rotated.length, 4);
			assert.equal(res.nginxReloaded, true);
			assert.equal(reloadCalls, 1);

			// Symlink targets untouched and no archives created for them
			assert.equal(fs.readFileSync(outsideSecret, "utf8"), "do not touch\n");
			assert.equal(fs.readFileSync(outsideBackend, "utf8"), `${"S".repeat(256)}\n`);
			assert.equal(fs.readFileSync(outsideSubAccess, "utf8"), "sub do not touch\n");
			assert.equal(fs.existsSync(path.join(logsDir, "evil_access.log.1.gz")), false);
			assert.equal(fs.existsSync(path.join(logsDir, "backend.log.1.gz")), false);
			assert.equal(fs.existsSync(path.join(outsideSubDir, "access.log.1.gz")), false);
		});
	});

	it("recovers cleanly from a corrupted state file and handles missing/stale nginx pid files", async () => {
		await withTmpDir(async (tmpDir) => {
			const now = 1_700_000_000_000;
			fs.writeFileSync(path.join(tmpDir, ".logrotate-state.json"), "{not valid json");
			const accessLog = path.join(tmpDir, "fallback_access.log");
			fs.writeFileSync(accessLog, "entry\n");
			setMtimeMs(accessLog, now - 10 * DAY_MS);

			const res = await rotateLogs({
				logsDir: tmpDir,
				pidFile: path.join(tmpDir, "missing-nginx.pid"),
				now,
				logger: silentLogger,
			});
			assert.deepEqual(res.rotated, [accessLog]);
			assert.equal(res.nginxReloaded, false);

			// signalNginxReopen edge cases: missing file, bad pid, symlink, stale PID (ESRCH)
			assert.equal(await signalNginxReopen(path.join(tmpDir, "nope.pid")), false);

			const badPidFile = path.join(tmpDir, "bad.pid");
			fs.writeFileSync(badPidFile, "not-a-pid\n");
			assert.equal(await signalNginxReopen(badPidFile), false);

			const stalePidFile = path.join(tmpDir, "stale.pid");
			fs.writeFileSync(stalePidFile, "99999999\n");
			assert.equal(await signalNginxReopen(stalePidFile), false);

			const symlinkPidFile = path.join(tmpDir, "link.pid");
			fs.symlinkSync(stalePidFile, symlinkPidFile);
			assert.equal(await signalNginxReopen(symlinkPidFile), false);
		});
	});
});
