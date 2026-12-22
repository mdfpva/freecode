#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const androidDir = path.join(root, "android");
const packageJson = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
const version = String(packageJson.version ?? "0.1.0");

const HELP = `Usage: node scripts/build-apk.mjs [options]

Builds a signed Android WebView APK wrapping the bundled FreeCode PWA.
Requires Java 17+ and an Android SDK with build-tools + a platform. The script
can download the SDK automatically with --bootstrap-sdk.

Options:
  --sdk <dir>            Android SDK root (default: ANDROID_HOME / ANDROID_SDK_ROOT)
  --bootstrap-sdk        Download command-line tools and install build-tools + platform if missing
  --out <file>           Output APK (default: dist/freecode.apk)
  --keystore <file>      Signing keystore (default: ~/.android/debug.keystore)
  --ks-pass <password>   Keystore password (default: android)
  --key-alias <alias>    Key alias (default: androiddebugkey)
  --key-pass <password>  Key password (default: same as --ks-pass)
  -h, --help             Show this help

Examples:
  npm run build:apk
  node scripts/build-apk.mjs --bootstrap-sdk
  node scripts/build-apk.mjs --keystore ~/freecode-release.jks --key-alias freecode
`;

function parseArgs(argv) {
  const options = {
    sdk: undefined,
    bootstrapSdk: false,
    out: undefined,
    keystore: undefined,
    ksPass: "android",
    keyAlias: "androiddebugkey",
    keyPass: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const take = () => {
      const value = argv[++i];
      if (value === undefined) {
        throw new Error(`${arg} requires a value`);
      }
      return value;
    };
    switch (arg) {
      case "--sdk":
        options.sdk = take();
        break;
      case "--bootstrap-sdk":
        options.bootstrapSdk = true;
        break;
      case "--out":
      case "-o":
        options.out = take();
        break;
      case "--keystore":
        options.keystore = take();
        break;
      case "--ks-pass":
        options.ksPass = take();
        break;
      case "--key-alias":
        options.keyAlias = take();
        break;
      case "--key-pass":
        options.keyPass = take();
        break;
      case "-h":
      case "--help":
        process.stdout.write(HELP);
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${arg} (try --help)`);
    }
  }
  return options;
}

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}

function log(message) {
  process.stdout.write(`${message}\n`);
}

function run(command, args, runOptions = {}) {
  const isWindowsScript = process.platform === "win32" && /\.(bat|cmd)$/i.test(command);
  const result = spawnSync(command, args, {
    cwd: runOptions.cwd ?? root,
    env: runOptions.env ?? process.env,
    input: runOptions.input,
    stdio: runOptions.capture ? ["pipe", "pipe", "pipe"] : runOptions.input !== undefined ? ["pipe", "inherit", "inherit"] : "inherit",
    encoding: "utf8",
    shell: isWindowsScript,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const output = runOptions.capture
      ? `\n${result.stdout ?? ""}${result.stderr ?? ""}`.trim()
      : "";
    throw new Error(
      `${path.basename(command)} exited with code ${result.status}${output ? `:\n${output}` : ""}`,
    );
  }
  return result;
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(dir) {
  try {
    return (await fs.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

function exeName(name, isWindows = process.platform === "win32") {
  return isWindows ? `${name}.exe` : name;
}

async function sdkIsReady(sdkRoot) {
  const buildToolsRoot = path.join(sdkRoot, "build-tools");
  const platformsRoot = path.join(sdkRoot, "platforms");
  if (!(await isDirectory(buildToolsRoot)) || !(await isDirectory(platformsRoot))) return false;
  const bt = (await fs.readdir(buildToolsRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  const pl = (await fs.readdir(platformsRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  if (bt.length === 0 || pl.length === 0) return false;
  let hasBuildTools = false;
  for (const entry of bt) {
    const dir = path.join(buildToolsRoot, entry.name);
    if (
      (await exists(path.join(dir, exeName("aapt2")))) &&
      (await exists(path.join(dir, exeName("zipalign")))) &&
      (await exists(path.join(dir, process.platform === "win32" ? "d8.bat" : "d8"))) &&
      (await exists(path.join(dir, process.platform === "win32" ? "apksigner.bat" : "apksigner")))
    ) {
      hasBuildTools = true;
      break;
    }
  }
  if (!hasBuildTools) return false;
  for (const entry of pl) {
    if (await exists(path.join(platformsRoot, entry.name, "android.jar"))) return true;
  }
  return false;
}

async function locateSdk(explicit) {
  const candidates = [
    explicit,
    process.env.FREECODE_ANDROID_SDK,
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(os.homedir(), "Android", "Sdk"),
    path.join(os.homedir(), "Library", "Android", "sdk"),
    "/opt/android-sdk",
    "/usr/local/lib/android/sdk",
  ].filter(Boolean);
  const seen = new Set();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (await sdkIsReady(resolved)) return resolved;
  }
  return undefined;
}

async function extractZip(zipPath, destination) {
  await fs.mkdir(destination, { recursive: true });
  const attempts =
    process.platform === "win32"
      ? [
          { command: "tar", args: ["-xf", zipPath, "-C", destination] },
          {
            command: "powershell",
            args: [
              "-NoProfile",
              "-Command",
              `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${destination.replace(/'/g, "''")}' -Force`,
            ],
          },
        ]
      : [
          { command: "unzip", args: ["-q", zipPath, "-d", destination] },
          { command: "tar", args: ["-xf", zipPath, "-C", destination] },
        ];
  const failures = [];
  for (const attempt of attempts) {
    const result = spawnSync(attempt.command, attempt.args, { encoding: "utf8" });
    if (!result.error && result.status === 0) return;
    failures.push(
      `${attempt.command}: ${result.error?.message ?? (result.stderr || result.stdout || `exit ${result.status}`).trim()}`,
    );
  }
  throw new Error(`Could not extract ${zipPath} (install unzip or tar):\n  ${failures.join("\n  ")}`);
}

async function download(url, destination) {
  log(`Downloading ${url}`);
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Download failed (${response.status} ${response.statusText}) for ${url}`);
  }
  const handle = await fs.open(destination, "w");
  try {
    let total = 0;
    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk);
      total += buffer.length;
      await handle.write(buffer);
    }
    log(`Downloaded ${(total / (1024 * 1024)).toFixed(1)} MB`);
  } finally {
    await handle.close();
  }
}

async function bootstrapSdk(targetDir) {
  const sdkRoot = path.resolve(targetDir);
  if (await sdkIsReady(sdkRoot)) return sdkRoot;
  log(`Setting up Android SDK in ${sdkRoot}`);
  const platform =
    process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux";
  const toolsUrl = `https://dl.google.com/android/repository/commandlinetools-${platform}-13114758_latest.zip`;
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "freecode-android-sdk-"));
  try {
    const zipPath = path.join(workDir, "cmdline-tools.zip");
    await download(toolsUrl, zipPath);
    const extractDir = path.join(workDir, "extract");
    await extractZip(zipPath, extractDir);
    const extractedTools = path.join(extractDir, "cmdline-tools");
    if (!(await isDirectory(extractedTools))) {
      throw new Error(`Unexpected command-line tools archive layout in ${toolsUrl}`);
    }
    const toolsRoot = path.join(sdkRoot, "cmdline-tools");
    const latestRoot = path.join(toolsRoot, "latest");
    await fs.mkdir(toolsRoot, { recursive: true });
    await fs.rm(latestRoot, { recursive: true, force: true });
    await fs.rename(extractedTools, latestRoot);

    const sdkmanager = path.join(
      latestRoot,
      "bin",
      process.platform === "win32" ? "sdkmanager.bat" : "sdkmanager",
    );
    if (!(await exists(sdkmanager))) {
      throw new Error(`sdkmanager not found after extracting tools at ${sdkmanager}`);
    }
    log("Accepting Android SDK licenses…");
    try {
      run(sdkmanager, [`--sdk_root=${sdkRoot}`, "--licenses"], {
        capture: true,
        input: `${"y\n".repeat(60)}`,
      });
    } catch {
      // Some sdkmanager versions return non-zero on EOF after all licenses are accepted; verify below.
    }
    log("Installing Android build-tools and platform…");
    run(
      sdkmanager,
      [`--sdk_root=${sdkRoot}`, "--install", "build-tools;35.0.0", "platforms;android-35"],
      { capture: true, input: `${"y\n".repeat(20)}` },
    );
    if (!(await sdkIsReady(sdkRoot))) {
      throw new Error(`Android SDK setup did not produce build-tools and a platform in ${sdkRoot}`);
    }
    return sdkRoot;
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
}

function compareVersions(a, b) {
  const parse = (value) => (value.match(/\d+/g) ?? []).map(Number);
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function findBuildTools(sdkRoot) {
  const toolsRoot = path.join(sdkRoot, "build-tools");
  const entries = (await fs.readdir(toolsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => compareVersions(b, a));
  for (const name of entries) {
    const dir = path.join(toolsRoot, name);
    const aapt2 = path.join(dir, exeName("aapt2"));
    const d8 = path.join(dir, process.platform === "win32" ? "d8.bat" : "d8");
    const zipalign = path.join(dir, exeName("zipalign"));
    const apksigner = path.join(dir, process.platform === "win32" ? "apksigner.bat" : "apksigner");
    if (
      (await exists(aapt2)) &&
      (await exists(d8)) &&
      (await exists(zipalign)) &&
      (await exists(apksigner))
    ) {
      return { name, dir, aapt2, d8, zipalign, apksigner };
    }
  }
  throw new Error(`No usable Android build-tools found in ${toolsRoot}`);
}

async function findAndroidJar(sdkRoot) {
  const platformsRoot = path.join(sdkRoot, "platforms");
  const entries = (await fs.readdir(platformsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && /^android-\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => compareVersions(b, a));
  for (const name of entries) {
    const jar = path.join(platformsRoot, name, "android.jar");
    if (await exists(jar)) return jar;
  }
  throw new Error(`No android.jar found in ${platformsRoot}; install a platform package such as platforms;android-35`);
}

function findJavaTool(name) {
  const javaHome = process.env.JAVA_HOME;
  const binary = process.platform === "win32" ? `${name}.exe` : name;
  if (javaHome) {
    const direct = path.join(javaHome, "bin", binary);
    // Existence is checked synchronously; if missing fall back to PATH.
    try {
      if (spawnSync(direct, ["-version"], { stdio: "ignore" }).status === 0) return direct;
    } catch {
      // fall through
    }
  }
  return name;
}

async function listFiles(dir, predicate) {
  const files = [];
  async function walk(current) {
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && predicate(full)) files.push(full);
    }
  }
  await walk(dir);
  return files;
}

async function buildApk() {
  let sdkRoot = await locateSdk(options.sdk);
  if (!sdkRoot && options.bootstrapSdk) {
    const target =
      options.sdk ??
      process.env.FREECODE_ANDROID_SDK ??
      path.join(os.homedir(), ".cache", "freecode", "android-sdk");
    sdkRoot = await bootstrapSdk(target);
  }
  if (!sdkRoot) {
    throw new Error(
      [
        "Android SDK not found (need build-tools and a platform).",
        "",
        "Options:",
        "  1. Automatic download (needs Java 17+, network, and unzip/tar):",
        "       node scripts/build-apk.mjs --bootstrap-sdk",
        "  2. Android Studio / sdkmanager: install \"build-tools;35.0.0\" and \"platforms;android-35\",",
        "     then set ANDROID_HOME or pass --sdk <sdk-dir>.",
        "  3. On-device Android/Termux does not need this APK build: use `freecode-lite.mjs` with",
        "     Node.js, or open the PWA from `freecode serve`.",
      ].join("\n"),
    );
  }
  const buildTools = await findBuildTools(sdkRoot);
  const androidJar = await findAndroidJar(sdkRoot);
  log(`Android SDK: ${sdkRoot}`);
  log(`  build-tools ${buildTools.name}; platform ${path.basename(path.dirname(androidJar))}`);

  // Refresh the web bundle embedded in the APK.
  run(process.execPath, [path.join(root, "scripts", "build-web.mjs")], { cwd: root });

  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), "freecode-apk-"));
  try {
    const assetsDir = path.join(stageDir, "assets");
    const webAssets = path.join(assetsDir, "web");
    const resDir = path.join(stageDir, "res");
    const genDir = path.join(stageDir, "gen");
    const classesDir = path.join(stageDir, "classes");
    const dexDir = path.join(stageDir, "dex");
    await fs.mkdir(webAssets, { recursive: true });
    await fs.mkdir(genDir, { recursive: true });
    await fs.mkdir(classesDir, { recursive: true });
    await fs.mkdir(dexDir, { recursive: true });

    await fs.cp(path.join(root, "dist", "web"), webAssets, {
      recursive: true,
      filter: (source) => !source.endsWith(".map"),
    });
    await fs.cp(path.join(androidDir, "res"), resDir, { recursive: true });
    const mipmapDir = path.join(resDir, "mipmap-xxxhdpi");
    await fs.mkdir(mipmapDir, { recursive: true });
    await fs.copyFile(
      path.join(root, "static", "icon-192.png"),
      path.join(mipmapDir, "ic_launcher.png"),
    );

    const compiledRes = path.join(stageDir, "compiled-res.zip");
    run(buildTools.aapt2, ["compile", "--dir", resDir, "-o", compiledRes], { capture: true });

    const baseApk = path.join(stageDir, "base.apk");
    run(
      buildTools.aapt2,
      [
        "link",
        "-o",
        baseApk,
        "-I",
        androidJar,
        "--manifest",
        path.join(androidDir, "AndroidManifest.xml"),
        "-A",
        assetsDir,
        "--java",
        genDir,
        "--version-code",
        "1",
        "--version-name",
        version,
        "--auto-add-overlay",
        compiledRes,
      ],
      { capture: true },
    );

    const rJavaFiles = await listFiles(genDir, (file) => file.endsWith(".java"));
    const javaFiles = [
      ...rJavaFiles,
      path.join(androidDir, "src", "dev", "freecode", "app", "MainActivity.java"),
    ];
    const javac = findJavaTool("javac");
    run(
      javac,
      [
        "-encoding",
        "UTF-8",
        "-source",
        "8",
        "-target",
        "8",
        "-Xlint:-options",
        "-classpath",
        androidJar,
        "-d",
        classesDir,
        ...javaFiles,
      ],
      { capture: true },
    );

    const classFiles = await listFiles(classesDir, (file) => file.endsWith(".class"));
    run(
      buildTools.d8,
      [
        "--release",
        "--min-api",
        "24",
        "--lib",
        androidJar,
        "--output",
        dexDir,
        ...classFiles,
      ],
      { capture: true },
    );

    const jar = findJavaTool("jar");
    run(jar, ["uf", baseApk, "-C", dexDir, "classes.dex"], { capture: true });

    const alignedApk = path.join(stageDir, "aligned.apk");
    run(buildTools.zipalign, ["-f", "-p", "4", baseApk, alignedApk], { capture: true });

    const outFile = path.resolve(
      process.cwd(),
      options.out ?? path.join(root, "dist", "freecode.apk"),
    );
    await fs.mkdir(path.dirname(outFile), { recursive: true });

    const keystorePath = path.resolve(
      options.keystore ??
        process.env.FREECODE_ANDROID_KEYSTORE ??
        path.join(os.homedir(), ".android", "debug.keystore"),
    );
    if (!(await exists(keystorePath))) {
      log(`Creating signing keystore ${keystorePath}`);
      await fs.mkdir(path.dirname(keystorePath), { recursive: true });
      run(
        findJavaTool("keytool"),
        [
          "-genkeypair",
          "-keystore",
          keystorePath,
          "-storepass",
          options.ksPass,
          "-keypass",
          options.keyPass ?? options.ksPass,
          "-alias",
          options.keyAlias,
          "-keyalg",
          "RSA",
          "-keysize",
          "2048",
          "-validity",
          "10000",
          "-dname",
          "CN=FreeCode Debug,O=FreeCode,C=US",
        ],
        { capture: true },
      );
      try {
        await fs.chmod(keystorePath, 0o600);
      } catch {
        // Best effort on platforms without POSIX permissions.
      }
    }

    await fs.rm(outFile, { force: true });
    run(
      buildTools.apksigner,
      [
        "sign",
        "--ks",
        keystorePath,
        "--ks-key-alias",
        options.keyAlias,
        "--ks-pass",
        `pass:${options.ksPass}`,
        "--key-pass",
        `pass:${options.keyPass ?? options.ksPass}`,
        "--out",
        outFile,
        alignedApk,
      ],
      { capture: true },
    );
    run(buildTools.apksigner, ["verify", outFile], { capture: true });

    const stat = await fs.stat(outFile);
    log(
      `Built signed Android APK -> ${outFile} (${Math.round(stat.size / 1024)} KB)\n` +
        `Install with: adb install -r ${path.relative(process.cwd(), outFile) || outFile}\n` +
        "Or copy the APK to the phone and open it (allow install from unknown sources).\n" +
        "Inside the app: local browser mode works offline; remote mode needs `freecode serve --host 0.0.0.0 --cors --token <secret>`.",
    );
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true });
  }
}

try {
  await buildApk();
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
