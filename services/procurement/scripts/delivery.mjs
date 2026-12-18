import {
  copyFileSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = resolve(root, "data/delivery");
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(resolve(output, "stage-"));
try {
  const files = [
    "README.md",
    "HANDOFF.md",
    "examples/http.json",
    ".env.example",
    ".node-version",
    "scripts/setup-dev.mjs",
    "scripts/client.mjs",
    "scripts/smoke.mjs",
    "fixtures/plan-read-model.example.json",
    "fixtures/smoke-input.example.json",
  ];
  function compiled(directory) {
    for (const entry of readdirSync(resolve(root, directory), {
      withFileTypes: true,
    })) {
      const path = directory + "/" + entry.name;
      if (entry.isDirectory()) compiled(path);
      else if (entry.isFile() && /\.(js|map)$/.test(entry.name))
        files.push(path);
    }
  }
  compiled("dist/src");
  for (const file of files) {
    mkdirSync(dirname(resolve(stage, file)), { recursive: true });
    copyFileSync(resolve(root, file), resolve(stage, file));
  }
  const source = JSON.parse(
    readFileSync(resolve(root, "package.json"), "utf8"),
  );
  const pkg = {
    name: source.name,
    version: source.version,
    private: true,
    type: source.type,
    engines: source.engines,
    dependencies: source.dependencies,
    files: [...files, "npm-shrinkwrap.json"],
    scripts: {
      "setup:dev": "node scripts/setup-dev.mjs",
      start: "node --env-file=.env dist/src/server.js",
      "check:orgp": "node --env-file-if-exists=.env dist/src/check-orgp.js",
      call: "node --env-file-if-exists=.env scripts/client.mjs",
      smoke: "node --env-file-if-exists=.env scripts/smoke.mjs",
    },
  };
  writeFileSync(
    resolve(stage, "package.json"),
    JSON.stringify(pkg, null, 2) + "\n",
  );
  // npm pack omits package-lock.json; shrinkwrap preserves the same locked graph.
  copyFileSync(
    resolve(root, "package-lock.json"),
    resolve(stage, "npm-shrinkwrap.json"),
  );
  const packDirectory = resolve(stage, "packed");
  mkdirSync(packDirectory);
  const packed = JSON.parse(
    execFileSync(
      process.execPath,
      [
        process.env.npm_execpath,
        "pack",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        packDirectory,
      ],
      {
        cwd: stage,
        windowsHide: true,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ),
  )[0];
  const allowed = new Set([...files, "package.json", "npm-shrinkwrap.json"]);
  if (packed.files.some((file) => !allowed.has(file.path)))
    throw new Error("DELIVERY_UNEXPECTED_FILE");
  const included = new Set(packed.files.map((file) => file.path));
  if ([...allowed].some((file) => !included.has(file)))
    throw new Error("DELIVERY_MISSING_FILE");
  const archive = resolve(output, packed.filename);
  copyFileSync(resolve(packDirectory, packed.filename), archive);
  const sha256 = createHash("sha256")
    .update(readFileSync(archive))
    .digest("hex");
  writeFileSync(archive + ".sha256", sha256 + "  " + packed.filename + "\n");
  console.info(
    JSON.stringify(
      {
        status: "DELIVERY_PACKED",
        archive,
        sha256,
        files: packed.files.map((file) => file.path),
      },
      null,
      2,
    ),
  );
} catch {
  console.error(
    "DELIVERY_FAILED: verify build output, npm availability and writable data/delivery.",
  );
  process.exitCode = 1;
} finally {
  if (dirname(stage) !== output)
    throw new Error("DELIVERY_STAGE_SCOPE_INVALID");
  rmSync(stage, { recursive: true, force: true });
}
