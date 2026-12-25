import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateDailyPlan, dateKey } from "../daily_plan.mjs";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA_DIR = process.env.EXAM_DATA_DIR ? path.resolve(process.env.EXAM_DATA_DIR) : path.join(ROOT, "data");
const PROGRESS_FILE = path.join(DATA_DIR, "progress.json");
const DAILY_FILE = path.join(DATA_DIR, "daily.json");

function readProgress() {
  try {
    const raw = JSON.parse(fs.readFileSync(PROGRESS_FILE, "utf8"));
    return raw && raw.state ? raw.state : raw;
  } catch {
    return null;
  }
}

const date = process.argv[2] || dateKey();
const plan = generateDailyPlan(readProgress(), date, { generatedBy: "scheduled-daily-review" });
fs.mkdirSync(DATA_DIR, { recursive: true });
const tmp = DAILY_FILE + ".tmp";
fs.writeFileSync(tmp, JSON.stringify(plan, null, 2), "utf8");
fs.renameSync(tmp, DAILY_FILE);

const counts = plan.sections.map(s => `${s.title} ${s.items.length}`).join(" / ");
console.log(`[daily] ${plan.date} ${plan.weekday} 已生成：共 ${plan.summary.totalTasks} 项（${counts}）`);
