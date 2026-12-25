import fs from 'node:fs';
import path from 'node:path';
import { format } from 'node:util';

/**
 * 按大小轮转的日志器
 *
 * 平台日志与每个 sync 服务的子进程输出都走这里：写盘前检查大小，
 * 超过上限就把当前文件改名归档，只保留最近 keep 份。
 */
export function createLogger(file, { maxBytes = 5 * 1024 * 1024, keep = 5, echo = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let bytes = 0;

  function stamp(d = new Date()) {
    const p = (n, w = 2) => String(n).padStart(w, '0');
    return (
      `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
      `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`
    );
  }

  function archives() {
    const base = path.basename(file);
    try {
      return fs
        .readdirSync(path.dirname(file))
        .filter((f) => f.startsWith(`${base}.`) && /^\d{8}-\d{6}-\d{3}(?:-\d+)?$/.test(f.slice(base.length + 1)))
        .sort();
    } catch {
      return [];
    }
  }

  function prune() {
    const list = archives();
    for (const f of list.slice(0, Math.max(0, list.length - keep))) {
      try {
        fs.rmSync(path.join(path.dirname(file), f), { force: true });
      } catch {
        /* 删不掉就留着，下次再试 */
      }
    }
  }

  function rotateIfNeeded(incoming = 0) {
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      bytes = 0;
      return;
    }
    if (size + incoming <= maxBytes) {
      bytes = size;
      return;
    }
    try {
      let archive = `${file}.${stamp()}`;
      for (let n = 1; fs.existsSync(archive); n++) archive = `${file}.${stamp()}-${n}`;
      fs.renameSync(file, archive);
      bytes = 0;
      prune();
    } catch {
      bytes = size;
    }
  }

  function append(text) {
    const buf = Buffer.from(text, 'utf8');
    rotateIfNeeded(buf.length);
    try {
      fs.appendFileSync(file, buf);
      bytes += buf.length;
    } catch {
      /* 写不进去时退回 stdout，至少别把日志彻底吞掉 */
      process.stdout.write(text);
    }
  }

  /** 平台事件日志：ISO 时间 + 级别 + util.format 参数 */
  function write(level, ...args) {
    const line = `${new Date().toISOString()} ${String(level).toUpperCase()} ${format(...args)}\n`;
    append(line);
    if (echo) process.stdout.write(line);
  }

  /** 子进程输出：逐行加时间戳；空行丢弃 */
  function writeLine(text, prefix = '') {
    const lines = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      append(`${new Date().toISOString()} ${prefix}${line}\n`);
    }
  }

  /** 读取文件末尾 lines 行（最多回读 512KB） */
  function tail(lines = 200) {
    const want = Math.min(Math.max(Number(lines) || 200, 1), 5000);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return [];
    }
    const maxRead = 512 * 1024;
    const length = Math.min(maxRead, stat.size);
    if (length <= 0) return [];
    const start = Math.max(0, stat.size - length);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buffer, 0, length, start);
    } finally {
      fs.closeSync(fd);
    }
    const arr = buffer.toString('utf8').split(/\r?\n/);
    if (start > 0 && arr.length) arr.shift();
    return arr.filter((line) => line.trim() !== '').slice(-want);
  }

  function info() {
    try {
      const stat = fs.statSync(file);
      return { file, exists: true, size: stat.size, mtime: stat.mtimeMs };
    } catch {
      return { file, exists: false, size: 0, mtime: 0 };
    }
  }

  rotateIfNeeded();
  return { file, write, writeLine, tail, info };
}
