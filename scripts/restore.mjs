import { loadConfig } from '../lib/config.mjs';
import { listSnapshots, restoreBackup } from '../lib/backup.mjs';

const args = process.argv.slice(2);
let snapshotDir = '';
let only = null;
let force = false;
let preRestore = true;
let list = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--force') force = true;
  else if (arg === '--skip-pre-restore') preRestore = false;
  else if (arg === '--list') list = true;
  else if (arg === '--only') only = args[++i] || '';
  else if (arg.startsWith('--only=')) only = arg.slice('--only='.length);
  else if (!arg.startsWith('--')) snapshotDir = arg;
}

const config = loadConfig();

if (list) {
  const snapshots = listSnapshots(config);
  console.log(`本地快照目录：${snapshots.localDir}`);
  for (const s of snapshots.local) {
    console.log(`  ${s.name}  files=${s.files}  bytes=${s.bytes}  createdAt=${s.createdAt || '-'}`);
  }
  if (snapshots.oneDriveDir) {
    console.log(`OneDrive 快照目录：${snapshots.oneDriveDir}`);
    for (const s of snapshots.oneDrive) {
      console.log(`  ${s.name}  files=${s.files}  bytes=${s.bytes}  createdAt=${s.createdAt || '-'}`);
    }
  }
  process.exit(0);
}

if (!snapshotDir) {
  console.error('用法：node scripts/restore.mjs <快照目录> [--only 服务id,platform] [--force] [--skip-pre-restore]');
  console.error('      node scripts/restore.mjs --list');
  process.exit(1);
}

try {
  const result = await restoreBackup({
    snapshotDir,
    config,
    only,
    force,
    preRestore,
    log: (line) => console.log(line),
  });
  console.log(`[restore] 完成 restored=${result.restored.join(',')} duration=${result.durationMs}ms`);
  if (result.preRestoreDir) console.log(`[restore] 恢复前现场：${result.preRestoreDir}`);
  console.log('[restore] 请重新启动被恢复的服务并确认健康检查通过。');
} catch (error) {
  console.error(`[restore] 失败：${error.message}`);
  process.exitCode = 1;
}
