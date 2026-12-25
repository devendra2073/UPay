import fs from "fs/promises";
import os from "os";
import path from "path";

const LOG_FILE = path.join(os.tmpdir(), "upay-error.log");

const logger = async (req, str) => {
  const method = req?.method || "SYS";
  const reqPath = req?.path || "-";
  const ip = req?.ip || "-";
  const msg = String(str || "").replace(/[\r\n]+/g, " ").slice(0, 500);
  const line = `[${new Date().toISOString()}] ${method} ${reqPath} ${ip} ${msg}\n`;
  console.error(line.trim());
  try {
    await fs.appendFile(LOG_FILE, line);
  } catch {
    // Ignore read-only filesystem errors on serverless platforms
  }
};

export default logger;