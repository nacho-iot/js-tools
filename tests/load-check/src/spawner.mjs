import { spawn } from "node:child_process";

spawn(process.execPath, ["-e", "setTimeout(() => {}, 25000)"], { stdio: ["ignore", "ignore", "inherit"] }).unref();
