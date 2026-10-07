import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

type RotationResult = {
  command: "rotate";
  action: "kept-current" | "no-eligible-account";
  selectedAlias: string | null;
  pool: "preferred" | null;
};

test("the Codex launcher refreshes and selects before forwarding arguments, and blocks unsafe selection", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-rotator-wrapper-"));
  const called = path.join(root, "called");
  await fs.writeFile(path.join(root, "codex"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CALLED"\n', { mode: 0o755 });
  await fs.writeFile(path.join(root, "codex-rotator"), `#!/bin/sh
if [ "$1" = refresh ]; then
  echo '{"command":"refresh-limits","failed":1,"completed":1,"total":2}'
  exit 1
fi
echo "$ROTATION"
`, { mode: 0o755 });
  const run = (rotation: RotationResult) => spawnSync(process.execPath,
    [path.resolve("bin/codex-rotator-wrap-codex.mjs"), "exec", "prompt with spaces"], {
      encoding: "utf8", env: { ...process.env, PATH: `${root}:/usr/bin:/bin`, CALLED: called,
        CODEX_ROTATOR_BYPASS: "0", ROTATION: JSON.stringify(rotation) },
    });
  const safe = run({ command: "rotate", action: "kept-current", selectedAlias: "team", pool: "preferred" });
  assert.equal(safe.status, 0, safe.stderr);
  assert.equal(await fs.readFile(called, "utf8"), "exec\nprompt with spaces\n");
  const unsafe = run({ command: "rotate", action: "no-eligible-account", selectedAlias: null, pool: null });
  assert.notEqual(unsafe.status, 0);
  assert.match(unsafe.stderr, /No|no.*safe/);
});
