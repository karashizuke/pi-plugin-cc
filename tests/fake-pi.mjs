#!/usr/bin/env node
// Fake `pi`: echoes argv to FAKE_PI_ARGV_FILE and replays FAKE_PI_SCRIPT (a JSON array of records).
import fs from "node:fs";
const argv = process.argv.slice(2);
if (process.env.FAKE_PI_ARGV_FILE) fs.writeFileSync(process.env.FAKE_PI_ARGV_FILE, JSON.stringify(argv));
if (argv[0] === "--version") { process.stdout.write("1.3.0\n"); process.exit(0); }
if (process.env.FAKE_PI_RAW) process.stdout.write(process.env.FAKE_PI_RAW);
const records = JSON.parse(process.env.FAKE_PI_SCRIPT ?? "[]");
for (const r of records) process.stdout.write(JSON.stringify(r) + "\n");
const exit = () => process.exit(Number(process.env.FAKE_PI_EXIT ?? 0));
if (process.env.FAKE_PI_SLEEP) setTimeout(exit, Number(process.env.FAKE_PI_SLEEP)); else exit();
