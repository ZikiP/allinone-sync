import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import { createLogger } from './logger.mjs';
import { collectStats } from './stats.mjs';
import { ROOT } from './config.mjs';

function attachStream(stream, logger, prefix) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (line.trim()) logger.writeLine(line, prefix);
    }
  });
  stream.on('end', () => {
    if (buffer.trim()) logger.writeLine(buffer, prefix);
    buffer = '';
  });
}

function waitForExit(state, timeoutMs) {
  return new Promise((resolve) => {
    const child = state.child;
    if (!child) {
      resolve(true);
      return;
    }
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.removeListener('exit', onExit);
      resolve(value);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

/**
 * 服务进程管理器
 *
 * 负责拉起每个 sync 服务子进程、收集输出到独立日志、轮询健康检查、
 * 异常退出后按退避自动重启，并向平台 API 提供统一状态。
 */
export function createSupervisor({ platform, services, logger }) {
  const states = new Map();
  let polling = false;
  let pollTimer = null;
  let shuttingDown = false;

  for (const svc of services) {
    states.set(svc.id, {
      svc,
      logger: createLogger(svc.logFile, {
        maxBytes: platform.logMaxBytes,
        keep: platform.logKeep,
      }),
      child: null,
      status: 'stopped',
      pid: null,
      startedAt: 0,
      restarts: 0,
      consecutiveRestarts: 0,
      intentionalStop: false,
      lastExit: null,
      error: null,
      health: { ok: false, status: 0, ms: 0, at: 0 },
      stats: null,
      statsAt: 0,
      restartTimer: null,
    });
  }

  function getStateEntry(id) {
    const state = states.get(id);
    if (!state) {
      const error = new Error(`未找到服务：${id}`);
      error.status = 404;
      throw error;
    }
    return state;
  }

  function publicState(state) {
    const { svc } = state;
    const alive = Boolean(state.child);
    return {
      id: svc.id,
      name: svc.name,
      description: svc.description,
      kind: svc.kind,
      port: svc.port,
      host: svc.host,
      url: svc.url,
      dir: svc.dir,
      entry: svc.entry,
      healthUrl: svc.healthUrl,
      status: state.status,
      running: alive,
      pid: state.pid,
      startedAt: state.startedAt || null,
      uptimeSeconds: alive && state.startedAt ? Math.max(0, Math.round((Date.now() - state.startedAt) / 1000)) : 0,
      health: state.health,
      stats: state.stats,
      statsAt: state.statsAt || null,
      restarts: state.restarts,
      lastExit: state.lastExit,
      error: state.error,
      autoRestart: svc.autoRestart,
      log: state.logger.info(),
    };
  }

  async function checkHealth(state) {
    const { svc } = state;
    const started = Date.now();
    let health = { ok: false, status: 0, ms: 0, at: 0 };
    let body = null;
    try {
      const response = await fetch(svc.healthUrl, { signal: AbortSignal.timeout(2500) });
      const text = await response.text();
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      health = { ok: response.ok, status: response.status, ms: Date.now() - started, at: Date.now() };
    } catch {
      health = { ok: false, status: 0, ms: Date.now() - started, at: Date.now() };
    }

    const previous = state.health;
    state.health = health;

    if (health.ok && !previous.ok) {
      logger.write('INFO', `[health] ${svc.id} 在线 (${health.ms}ms)`);
      state.logger.writeLine(`[platform] 健康检查通过 (${health.ms}ms)`, '');
      if (state.child && (state.status === 'starting' || state.status === 'unhealthy')) state.status = 'running';
    } else if (!health.ok && previous.ok) {
      logger.write('WARN', `[health] ${svc.id} 离线 (status=${health.status})`);
      state.logger.writeLine(`[platform] 健康检查失败 status=${health.status}`, '');
      if (state.child && state.status === 'running') state.status = 'unhealthy';
    } else if (health.ok && state.child && state.status === 'starting') {
      state.status = 'running';
    }

    if (health.ok) {
      try {
        state.stats = await collectStats(svc, body);
        state.statsAt = Date.now();
      } catch {
        /* 统计失败不影响健康状态 */
      }
    }
    return health;
  }

  async function pollAll() {
    if (polling || shuttingDown) return;
    polling = true;
    try {
      await Promise.all([...states.values()].map((state) => checkHealth(state)));
    } finally {
      polling = false;
    }
  }

  function startPolling() {
    if (pollTimer) return;
    void pollAll();
    pollTimer = setInterval(() => void pollAll(), platform.healthIntervalMs);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  function portPid(port) {
    return new Promise((resolve) => {
      if (process.platform !== 'win32') {
        resolve(null);
        return;
      }
      execFile(
        'netstat.exe',
        ['-ano'],
        { windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => {
          if (error) {
            resolve(null);
            return;
          }
          for (const line of String(stdout).split(/\r?\n/)) {
            if (!line.includes(`:${port} `) || !/LISTENING/i.test(line)) continue;
            const parts = line.trim().split(/\s+/);
            const pid = Number(parts[parts.length - 1]);
            if (Number.isInteger(pid) && pid > 0) {
              resolve(pid);
              return;
            }
          }
          resolve(null);
        },
      );
    });
  }

  async function start(id) {
    const state = getStateEntry(id);
    const { svc } = state;
    if (state.child) return { ok: true, status: state.status, already: true, pid: state.pid };
    if (!fs.existsSync(svc.entry)) {
      state.status = 'error';
      state.error = `入口文件不存在：${svc.entry}`;
      logger.write('ERROR', `[supervisor] ${svc.id} ${state.error}`);
      const error = new Error(state.error);
      error.status = 500;
      throw error;
    }

    if (state.restartTimer) clearTimeout(state.restartTimer);
    state.restartTimer = null;
    state.intentionalStop = false;
    state.error = null;

    // 端口残留清理：平台被强杀后子进程可能变成孤儿，直接再拉会 EADDRINUSE
    const existingPid = await portPid(svc.port);
    if (existingPid) {
      logger.write('WARN', `[supervisor] 端口 ${svc.port} 被残留进程 ${existingPid} 占用，先结束它`);
      state.logger.writeLine(`[platform] 端口 ${svc.port} 存在残留进程 pid=${existingPid}，正在清理`, '');
      await forceKill(existingPid);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    const env = {
      ...process.env,
      ...svc.env,
      PORT: String(svc.port),
      HOST: svc.host,
      ALLINONE_ROOT: ROOT,
      ALLINONE_SERVICE_ID: svc.id,
    };

    let child;
    try {
      child = spawn(process.execPath, [svc.entry], {
        cwd: svc.dir,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      state.status = 'error';
      state.error = String(error.message || error);
      logger.write('ERROR', `[supervisor] 启动 ${svc.id} 失败：${state.error}`);
      throw error;
    }

    state.child = child;
    state.pid = child.pid;
    state.startedAt = Date.now();
    state.status = 'starting';
    state.health = { ok: false, status: 0, ms: 0, at: 0 };

    logger.write('INFO', `[supervisor] 启动 ${svc.id} pid=${child.pid} port=${svc.port}`);
    state.logger.writeLine(`[platform] 启动服务 pid=${child.pid} port=${svc.port}`, '');

    attachStream(child.stdout, state.logger, '');
    attachStream(child.stderr, state.logger, '[stderr] ');

    child.on('error', (error) => {
      state.error = String(error.message || error);
      logger.write('ERROR', `[supervisor] ${svc.id} 进程错误：${state.error}`);
      state.logger.writeLine(`[platform] 进程错误：${state.error}`, '');
    });

    child.on('exit', (code, signal) => {
      if (state.child !== child) return;
      const ranMs = state.startedAt ? Date.now() - state.startedAt : 0;
      const intentional = state.intentionalStop;
      state.child = null;
      state.pid = null;
      state.lastExit = { code, signal, at: Date.now() };
      state.status = intentional || code === 0 ? 'stopped' : 'crashed';
      logger.write(
        intentional || code === 0 ? 'INFO' : 'WARN',
        `[supervisor] ${svc.id} 退出 code=${code} signal=${signal || '-'} 运行 ${Math.round(ranMs / 1000)}s`,
      );
      state.logger.writeLine(`[platform] 进程退出 code=${code} signal=${signal || '-'}`, '');

      if (ranMs > 60000) state.consecutiveRestarts = 0;

      if (!intentional && code !== 0 && !shuttingDown && svc.autoRestart && platform.autoRestart) {
        state.consecutiveRestarts += 1;
        state.restarts += 1;
        if (state.consecutiveRestarts <= svc.maxRestarts) {
          const delay = Math.min(30000, 1000 * 2 ** Math.min(state.consecutiveRestarts - 1, 5));
          logger.write(
            'WARN',
            `[supervisor] ${svc.id} 将在 ${delay}ms 后自动重启（第 ${state.consecutiveRestarts} 次）`,
          );
          state.restartTimer = setTimeout(() => {
            state.restartTimer = null;
            if (shuttingDown || state.child) return;
            start(svc.id).catch((error) => {
              logger.write('ERROR', `[supervisor] 自动重启 ${svc.id} 失败：${error.message}`);
            });
          }, delay);
          if (typeof state.restartTimer.unref === 'function') state.restartTimer.unref();
        } else {
          state.status = 'failed';
          logger.write('ERROR', `[supervisor] ${svc.id} 连续异常退出 ${state.consecutiveRestarts} 次，停止自动重启`);
        }
      }
    });

    return { ok: true, status: state.status, pid: child.pid };
  }

  async function forceKill(pid) {
    if (!pid) return;
    await new Promise((resolve) => {
      if (process.platform === 'win32') {
        execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
      } else {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* 进程可能已经退出 */
        }
        resolve();
      }
    });
  }

  async function stop(id) {
    const state = getStateEntry(id);
    if (state.restartTimer) {
      clearTimeout(state.restartTimer);
      state.restartTimer = null;
    }
    if (!state.child) {
      state.intentionalStop = true;
      state.status = 'stopped';
      return { ok: true, status: 'stopped', already: true };
    }
    state.intentionalStop = true;
    const child = state.child;
    const pid = child.pid;
    logger.write('INFO', `[supervisor] 停止 ${id} pid=${pid}`);
    state.logger.writeLine('[platform] 正在停止服务', '');

    try {
      child.kill();
    } catch {
      /* ignore */
    }
    const exited = await waitForExit(state, state.svc.stopTimeoutMs);
    if (!exited) {
      logger.write('WARN', `[supervisor] ${id} 未在 ${state.svc.stopTimeoutMs}ms 内退出，强制结束 pid=${pid}`);
      await forceKill(pid);
      await waitForExit(state, 2000);
    }
    state.status = 'stopped';
    return { ok: true, status: 'stopped' };
  }

  async function restart(id) {
    await stop(id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    return start(id);
  }

  async function waitReady(id, timeoutMs) {
    const state = getStateEntry(id);
    const deadline = Date.now() + (timeoutMs || state.svc.startTimeoutMs);
    while (Date.now() < deadline) {
      await checkHealth(state);
      if (state.health.ok) return true;
      if (!state.child) return false;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return state.health.ok;
  }

  function getStates() {
    return [...states.values()].map(publicState);
  }

  function getState(id) {
    return publicState(getStateEntry(id));
  }

  function getLogs(serviceId, lines = 200) {
    if (serviceId === 'platform') {
      return { service: 'platform', file: logger.file, lines: logger.tail(lines) };
    }
    if (serviceId === 'all') {
      const logs = { platform: logger.tail(lines) };
      for (const [id, state] of states) logs[id] = state.logger.tail(lines);
      return { service: 'all', logs };
    }
    const state = getStateEntry(serviceId);
    return { service: serviceId, file: state.logger.file, lines: state.logger.tail(lines) };
  }

  async function stopAll() {
    shuttingDown = true;
    stopPolling();
    for (const state of states.values()) {
      if (state.restartTimer) {
        clearTimeout(state.restartTimer);
        state.restartTimer = null;
      }
    }
    await Promise.all([...states.keys()].map((id) => stop(id).catch(() => {})));
  }

  return {
    start,
    stop,
    restart,
    waitReady,
    startPolling,
    stopPolling,
    pollAll,
    getStates,
    getState,
    getLogs,
    stopAll,
  };
}
