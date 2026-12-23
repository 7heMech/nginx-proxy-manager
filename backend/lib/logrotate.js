import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setup as defaultLogger } from "../logger.js";

const DEFAULT_LOGS_DIR = "/data/logs";
const DEFAULT_PID_FILE = "/run/nginx/nginx.pid";
const STATE_FILE_NAME = ".logrotate-state.json";
const DEFAULT_WEEKLY_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_BACKEND_MAX_BYTES = 10 * 1024 * 1024;
const ACCESS_MAX_ROTATIONS = 4;
const ERROR_MAX_ROTATIONS = 10;
const BACKEND_MAX_ROTATIONS = 5;
const LOG_FILE_MODE = 0o644;

/**
 * Checks whether a path exists and is a regular file (never following symlinks).
 *
 * @param {string} filePath
 * @returns {Promise<fs.Stats|null>}
 */
const lstatRegularFile = async (filePath) => {
	try {
		const stat = await fs.promises.lstat(filePath);
		if (stat.isSymbolicLink() || !stat.isFile()) {
			return null;
		}
		return stat;
	} catch (err) {
		if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
			return null;
		}
		throw err;
	}
};

/**
 * Writes content atomically via a new sibling temp file so symlinks at targetPath are never followed.
 *
 * @param {string} targetPath
 * @param {string|Uint8Array} content
 * @param {number} [mode]
 */
const atomicWriteFile = async (targetPath, content, mode = LOG_FILE_MODE) => {
	const dir = path.dirname(targetPath);
	const tmpPath = path.join(dir, `.${path.basename(targetPath)}.tmp-${crypto.randomUUID()}`);
	try {
		await fs.promises.writeFile(tmpPath, content, { mode, flag: "wx" });
		await fs.promises.chmod(tmpPath, mode);
		await fs.promises.rename(tmpPath, targetPath);
	} catch (err) {
		await fs.promises.unlink(tmpPath).catch(() => {});
		throw err;
	}
};

/**
 * Shifts compressed archive generations: .(N-1).gz -> .N.gz, ..., .1.gz -> .2.gz,
 * removing .N.gz first so at most maxRotations archives are retained.
 *
 * @param {string} filePath
 * @param {number} maxRotations
 */
const shiftArchives = async (filePath, maxRotations) => {
	if (maxRotations <= 0) {
		return;
	}

	const oldestPath = `${filePath}.${maxRotations}.gz`;
	await fs.promises.unlink(oldestPath).catch((err) => {
		if (err?.code !== "ENOENT") {
			throw err;
		}
	});

	for (let i = maxRotations - 1; i >= 1; i--) {
		const src = `${filePath}.${i}.gz`;
		const dest = `${filePath}.${i + 1}.gz`;
		const stat = await lstatRegularFile(src);
		if (!stat) {
			continue;
		}
		await fs.promises.rename(src, dest);
	}
};

/**
 * Reads rotation timestamps from the JSON state file inside logsDir.
 *
 * @param {string} stateFilePath
 * @param {object} logger
 * @returns {Promise<Record<string, number>>}
 */
const readState = async (stateFilePath, logger) => {
	const stat = await lstatRegularFile(stateFilePath);
	if (!stat) {
		return {};
	}

	try {
		const raw = await fs.promises.readFile(stateFilePath, "utf8");
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return {};
		}
		const state = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value === "number" && Number.isFinite(value)) {
				state[key] = value;
			}
		}
		return state;
	} catch (err) {
		logger.warn(`Failed to read logrotate state file ${stateFilePath}:`, err);
		return {};
	}
};

/**
 * Discovers nginx access and error log candidates matching:
 * - *_access.log in logsDir and access.log in direct subdirectories (maxRotations = 4)
 * - *_error.log in logsDir and error.log in direct subdirectories (maxRotations = 10)
 *
 * Symlinks and symlinked subdirectories are skipped.
 *
 * @param {string} logsDir
 * @returns {Promise<Array<{ filePath: string, relKey: string, maxRotations: number }>>}
 */
const discoverNginxLogs = async (logsDir) => {
	let entries;
	try {
		entries = await fs.promises.readdir(logsDir, { withFileTypes: true });
	} catch (err) {
		if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
			return [];
		}
		throw err;
	}

	const candidates = [];

	for (const entry of entries) {
		const name = entry.name;
		if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\")) {
			continue;
		}
		if (entry.isSymbolicLink()) {
			continue;
		}

		const fullPath = path.join(logsDir, name);

		if (entry.isFile()) {
			if (name.endsWith("_access.log")) {
				candidates.push({ filePath: fullPath, relKey: name, maxRotations: ACCESS_MAX_ROTATIONS });
			} else if (name.endsWith("_error.log")) {
				candidates.push({ filePath: fullPath, relKey: name, maxRotations: ERROR_MAX_ROTATIONS });
			}
		} else if (entry.isDirectory()) {
			candidates.push({
				filePath: path.join(fullPath, "access.log"),
				relKey: `${name}/access.log`,
				maxRotations: ACCESS_MAX_ROTATIONS,
			});
			candidates.push({
				filePath: path.join(fullPath, "error.log"),
				relKey: `${name}/error.log`,
				maxRotations: ERROR_MAX_ROTATIONS,
			});
		}
	}

	candidates.sort((a, b) => (a.relKey < b.relKey ? -1 : a.relKey > b.relKey ? 1 : 0));
	return candidates;
};

/**
 * Sends SIGUSR1 to the running nginx master process so it reopens log descriptors.
 * Missing pid files and stale PIDs are ignored.
 *
 * @param {string} [pidFile]
 * @returns {Promise<boolean>}
 */
const signalNginxReopen = async (pidFile = DEFAULT_PID_FILE) => {
	const stat = await lstatRegularFile(pidFile);
	if (!stat) {
		return false;
	}

	const raw = await fs.promises.readFile(pidFile, "utf8");
	const pid = Number.parseInt(raw.trim(), 10);
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}

	try {
		process.kill(pid, "SIGUSR1");
		return true;
	} catch (err) {
		if (err?.code === "ESRCH" || err?.code === "EPERM") {
			return false;
		}
		throw err;
	}
};

/**
 * Rotates backend.log using copytruncate semantics when its size reaches maxBytes.
 * Opens with O_NOFOLLOW so symlinks are skipped without TOCTOU races, and truncates
 * the same file descriptor in place so the open append-mode WriteStream keeps writing.
 *
 * @param {string} backendLogPath
 * @param {number} maxBytes
 * @param {number} maxRotations
 * @returns {Promise<boolean>}
 */
const rotateBackendLog = async (backendLogPath, maxBytes, maxRotations) => {
	let handle;
	try {
		handle = await fs.promises.open(backendLogPath, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
	} catch (err) {
		if (err?.code === "ENOENT" || err?.code === "ELOOP" || err?.code === "EISDIR") {
			return false;
		}
		throw err;
	}

	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size === 0 || stat.size < maxBytes) {
			return false;
		}

		const content = await handle.readFile();
		const compressed = Bun.gzipSync(content);
		await shiftArchives(backendLogPath, maxRotations);
		await atomicWriteFile(`${backendLogPath}.1.gz`, compressed, LOG_FILE_MODE);
		await handle.truncate(0);
		return true;
	} finally {
		await handle.close();
	}
};

/**
 * Creates a fresh empty log file with mode 0644 without following symlinks.
 *
 * @param {string} filePath
 */
const createEmptyLogFile = async (filePath) => {
	let handle;
	try {
		handle = await fs.promises.open(
			filePath,
			fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
			LOG_FILE_MODE,
		);
		await handle.chmod(LOG_FILE_MODE);
	} catch (err) {
		if (err?.code !== "EEXIST") {
			throw err;
		}
	} finally {
		if (handle) {
			await handle.close();
		}
	}
};

/**
 * Rotates nginx access/error logs (weekly) and backend.log (size-based copytruncate).
 *
 * @param {object} [options]
 * @param {string} [options.logsDir]
 * @param {string} [options.pidFile]
 * @param {number} [options.now]
 * @param {number} [options.weeklyIntervalMs]
 * @param {number} [options.backendMaxBytes]
 * @param {Function} [options.signalNginx]
 * @param {object} [options.logger]
 * @returns {Promise<{ rotated: string[], nginxReloaded: boolean }>}
 */
const rotateLogs = async (options = {}) => {
	const {
		logsDir = DEFAULT_LOGS_DIR,
		pidFile = DEFAULT_PID_FILE,
		now = Date.now(),
		weeklyIntervalMs = DEFAULT_WEEKLY_INTERVAL_MS,
		backendMaxBytes = DEFAULT_BACKEND_MAX_BYTES,
		signalNginx = () => signalNginxReopen(pidFile),
		logger = defaultLogger,
	} = options;

	const stateFilePath = path.join(logsDir, STATE_FILE_NAME);
	const rotated = [];
	let nginxReloaded = false;

	const nginxCandidates = await discoverNginxLogs(logsDir);
	const state = await readState(stateFilePath, logger);
	let stateDirty = false;
	const activeRelKeys = new Set();
	const pendingCompressions = [];

	// Step 1: Rename due nginx logs and recreate empty 0644 log files.
	for (const candidate of nginxCandidates) {
		const { filePath, relKey, maxRotations } = candidate;
		try {
			const stat = await lstatRegularFile(filePath);
			if (!stat) {
				continue;
			}
			activeRelKeys.add(relKey);

			// notifempty: do not rotate empty files
			if (stat.size === 0) {
				continue;
			}

			const hasRecordedTime = typeof state[relKey] === "number" && Number.isFinite(state[relKey]);
			const lastRotatedMs = hasRecordedTime ? state[relKey] : Math.min(now, stat.mtimeMs);

			if (now - lastRotatedMs < weeklyIntervalMs) {
				if (!hasRecordedTime) {
					state[relKey] = lastRotatedMs;
					stateDirty = true;
				}
				continue;
			}

			await shiftArchives(filePath, maxRotations);
			const pendingPath = `${filePath}.rotating-${crypto.randomUUID()}`;
			await fs.promises.rename(filePath, pendingPath);
			await createEmptyLogFile(filePath);

			state[relKey] = now;
			stateDirty = true;
			pendingCompressions.push({ filePath, pendingPath });
			rotated.push(filePath);
		} catch (err) {
			logger.warn(`Failed to rotate log ${filePath}:`, err);
		}
	}

	// Step 2: Send SIGUSR1 once (sharedscripts) so nginx reopens all rotated log files.
	if (pendingCompressions.length > 0) {
		try {
			nginxReloaded = Boolean(await signalNginx());
		} catch (err) {
			logger.warn("Failed to signal nginx after log rotation:", err);
		}
	}

	// Step 3: Compress renamed nginx logs to .1.gz and remove the intermediate files.
	for (const { filePath, pendingPath } of pendingCompressions) {
		try {
			const content = await fs.promises.readFile(pendingPath);
			const compressed = Bun.gzipSync(content);
			await atomicWriteFile(`${filePath}.1.gz`, compressed, LOG_FILE_MODE);
			await fs.promises.unlink(pendingPath);
		} catch (err) {
			logger.warn(`Failed to compress rotated log ${filePath}:`, err);
		}
	}

	// Prune state entries for removed log files.
	for (const key of Object.keys(state)) {
		if (!activeRelKeys.has(key)) {
			delete state[key];
			stateDirty = true;
		}
	}

	if (stateDirty) {
		try {
			await atomicWriteFile(stateFilePath, `${JSON.stringify(state, null, "\t")}\n`, LOG_FILE_MODE);
		} catch (err) {
			logger.warn(`Failed to write logrotate state file ${stateFilePath}:`, err);
		}
	}

	// Step 4: Size-based copytruncate rotation for backend.log (does not signal nginx).
	const backendLogPath = path.join(logsDir, "backend.log");
	try {
		const backendRotated = await rotateBackendLog(backendLogPath, backendMaxBytes, BACKEND_MAX_ROTATIONS);
		if (backendRotated) {
			rotated.push(backendLogPath);
		}
	} catch (err) {
		logger.warn(`Failed to rotate log ${backendLogPath}:`, err);
	}

	return { rotated, nginxReloaded };
};

export {
	ACCESS_MAX_ROTATIONS,
	BACKEND_MAX_ROTATIONS,
	DEFAULT_BACKEND_MAX_BYTES,
	DEFAULT_WEEKLY_INTERVAL_MS,
	ERROR_MAX_ROTATIONS,
	rotateLogs,
	signalNginxReopen,
};
