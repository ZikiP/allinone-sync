import { loadConfig } from '../lib/config.mjs';
import { runBackup } from '../lib/backup.mjs';

const args = process.argv.slice(2);
const toOneDrive = !args.includes('--no-onedrive');

try {
  const config = loadConfig();
  const result = await runBackup({ config, toOneDrive });
  console.log(
    `[backup] 完成 snapshot=${result.snapshot} files=${result.files} bytes=${result.bytes}` +
      (result.oneDriveSnapshot ? ` onedrive=${result.oneDriveSnapshot}` : ''),
  );
} catch (error) {
  console.error(`[backup] 失败：${error.message}`);
  process.exitCode = 1;
}
