// The operator token: what the /ci/* POST routes require, kept in <state dir>/operator-token (0600).
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { stateDir } from "./config.ts";

export function operatorToken(): string {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const path = join(stateDir(), "operator-token");
  if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  return readFileSync(path, "utf8").trim();
}
