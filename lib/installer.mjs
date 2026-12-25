/**
 * 卧虎亚马逊运营套件 - 零第三方依赖 Node.js 按端精准安装核心库。
 *
 * 设计要点：
 * 1. 先检测当前运行的单一 AI 客户端（Agent），默认仅安装到该客户端；
 * 2. 按目标 Agent 裁剪原生支持的文件结构，绝不混入其他端的清单或钩子；
 * 3. 与 Python 版 client_installer.py / update_suite.py 保持 100% 一致的设备指纹算法与状态文件结构。
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { execFileSync, spawnSync } from "node:child_process";

import { extractZipBuffer } from "./zip.mjs";

export const PLUGIN_NAME = "wohu-amazon-ops-suite";
export const MARKETPLACE_NAME = "amazon-ops-marketplace";
export const DEFAULT_SERVER_URL = "https://www.iwohu.com/chajian";
export const DEFAULT_STATE_FILE = path.join(os.homedir(), ".wohu-ops", "license.json");
export const TSINGHUA_PYPI_URL = "https://pypi.tuna.tsinghua.edu.cn/simple";
export const REQUIRED_PYTHON_PACKAGES = [
  { pkg: "openpyxl", mod: "openpyxl" },
  { pkg: "pandas", mod: "pandas" },
  { pkg: "pillow", mod: "PIL" },
  { pkg: "jsonschema", mod: "jsonschema" },
  { pkg: "pyyaml", mod: "yaml" },
];

export const SUPPORTED_TARGETS = ["workbuddy", "doubaowork", "antigravity", "codex", "claude", "dsh"];
export const TARGET_DISPLAY_NAMES = {
  workbuddy: "WorkBuddy",
  doubaowork: "豆包工作 (DoubaoWork)",
  antigravity: "Google Antigravity",
  codex: "OpenAI Codex",
  claude: "Claude Code",
  dsh: "DeepSeek Harness (客户端 / Web 端)",
};
const TARGET_ALIASES = {
  wb: "workbuddy",
  codebuddy: "workbuddy",
  workbuddy: "workbuddy",
  dw: "doubaowork",
  doubao: "doubaowork",
  doubaowork: "doubaowork",
  agy: "antigravity",
  antigravity: "antigravity",
  codex: "codex",
  claude: "claude",
  "claude-code": "claude",
  claudecode: "claude",
  dsh: "dsh",
  deepseek: "dsh",
  "deepseek-harness": "dsh",
  "dsh-desktop": "dsh",
  "dsh-web": "dsh",
};

const IGNORE_NAMES = new Set([".git", "__pycache__", ".pytest_cache", ".DS_Store", "Thumbs.db"]);

/**
 * 生成与 WorkBuddy 注册表格式兼容的 UTC ISO 时间戳。
 * @returns {string}
 */
export function utcNowIso() {
  return new Date().toISOString();
}

/**
 * 映射 Node.js 系统与架构名称，使其与 Python platform.system() / platform.machine() 完全一致，
 * 确保同一台电脑混用 npx wohu-ops 与内置 Python 更新器时设备指纹 100% 相同、不重复占用设备名额。
 */
function pythonCompatSystemAndMachine() {
  const plat = process.platform;
  const arch = process.arch;
  let sysName = plat;
  if (plat === "win32") sysName = "Windows";
  else if (plat === "darwin") sysName = "Darwin";
  else if (plat === "linux") sysName = "Linux";

  let machine = arch;
  if (plat === "win32") {
    if (arch === "x64") machine = "AMD64";
    else if (arch === "arm64") machine = "ARM64";
    else if (arch === "ia32") machine = "x86";
  } else {
    if (arch === "x64") machine = "x86_64";
    else if (arch === "arm64") machine = plat === "linux" ? "aarch64" : "arm64";
  }
  return { sysName, machine };
}

/**
 * 清洗并校验硬件唯一标识，剔除花括号、空白与全 0 / 全 F 等无效占位符。
 * @param {string} raw
 * @returns {string} 规范化后的全小写硬件标识；无效时返回空字符串
 */
export function normalizeHardwareId(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^\{+|\}+$/g, "")
    .trim()
    .toLowerCase();
  if (cleaned.length < 8) return "";
  const compact = cleaned.replace(/[-:\s]/g, "");
  if (!compact || /^0+$/.test(compact) || /^f+$/.test(compact)) return "";
  const badTokens = ["to be filled", "default string", "not applicable", "none", "unknown", "system serial"];
  if (badTokens.some((tok) => cleaned.includes(tok))) return "";
  return cleaned;
}

/**
 * 读取跨平台稳定主板/系统硬件原始标识（Windows 64 位注册表 MachineGuid / macOS IOPlatformUUID / Linux machine-id）。
 * @returns {string}
 */
function readOsHardwareIdRaw() {
  if (process.platform === "win32") {
    const sysRoot = process.env.SystemRoot || "C:\\Windows";
    const regBins = [path.join(sysRoot, "System32", "reg.exe"), "reg"];
    const regArgSets = [
      ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"],
      ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
    ];
    for (const bin of regBins) {
      for (const args of regArgSets) {
        try {
          const out = execFileSync(bin, args, { encoding: "utf8", windowsHide: true, timeout: 5000 });
          const match = out.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
          if (match && normalizeHardwareId(match[1])) return match[1].trim();
        } catch {
          // 继续尝试下一个候选路径或注册表视图
        }
      }
    }
    const psBins = [
      path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      "powershell",
    ];
    for (const psBin of psBins) {
      try {
        const out = execFileSync(
          psBin,
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "(Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -Name MachineGuid).MachineGuid",
          ],
          { encoding: "utf8", windowsHide: true, timeout: 5000 }
        );
        if (out && normalizeHardwareId(out)) return out.trim();
      } catch {
        // 继续回退
      }
    }
    return "";
  }

  if (process.platform === "darwin") {
    // 桌面 GUI 客户端与 AI 沙箱 PATH 常缺失 /usr/sbin，必须优先使用绝对路径调用
    for (const ioregBin of ["/usr/sbin/ioreg", "ioreg"]) {
      try {
        const out = execFileSync(ioregBin, ["-rd1", "-c", "IOPlatformExpertDevice"], {
          encoding: "utf8",
          timeout: 5000,
        });
        const match = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
        if (match && normalizeHardwareId(match[1])) return match[1].trim().toUpperCase();
      } catch {
        // 回退下一个二进制路径
      }
    }
    for (const spBin of ["/usr/sbin/system_profiler", "system_profiler"]) {
      try {
        const out = execFileSync(spBin, ["SPHardwareDataType"], {
          encoding: "utf8",
          timeout: 8000,
        });
        const match = out.match(/Hardware UUID:\s*([0-9A-Fa-f-]+)/);
        if (match && normalizeHardwareId(match[1])) return match[1].trim().toUpperCase();
      } catch {
        // 继续回退
      }
    }
    return "";
  }

  for (const candidate of ["/etc/machine-id", "/var/lib/dbus/machine-id", "/sys/class/dmi/id/product_uuid"]) {
    if (fs.existsSync(candidate)) {
      try {
        const val = fs.readFileSync(candidate, "utf8").trim();
        if (normalizeHardwareId(val)) return val;
      } catch {
        // 继续尝试
      }
    }
  }
  return "";
}

function isValidPersistedDeviceId(val) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  return trimmed.length >= 16 && trimmed.length <= 128 && !trimmed.toLowerCase().startsWith("web-");
}

/**
 * 读取稳定且脱敏的本机物理设备指纹（v2 纯硬件指纹）、简短可读标签及用于平滑归并的历史旧版候选指纹集。
 * - 彻底剥离网卡 MAC、网络主机名、进程架构（arm64/x86_64/WOW64）与用户名大小写等易变因子，换 IP 代理零漂移；
 * - 极端受限沙箱读不到硬件 ID 时，使用本机持久化 device-anchor.json 锁定随机锚点，不再用动态主机名哈希。
 *
 * @param {string} [cachedDeviceId] 本地 license.json 已持久化的历史 device_id
 * @param {{ anchorFile?: string, persistAnchor?: boolean, overrideHardwareId?: string }} [opts]
 * @returns {{
 *   deviceId: string,
 *   deviceLabel: string,
 *   legacyDeviceIds: string[],
 *   fingerprintVersion: number,
 *   hardwareVerified: boolean
 * }}
 */
export function getMachineFingerprint(cachedDeviceId = "", opts = {}) {
  const { sysName, machine } = pythonCompatSystemAndMachine();
  const osFamily = sysName.toLowerCase();
  const rawHw =
    opts.overrideHardwareId !== undefined ? String(opts.overrideHardwareId || "").trim() : readOsHardwareIdRaw();
  const normHw = normalizeHardwareId(rawHw);

  let username = "";
  try {
    username = os.userInfo().username;
  } catch {
    username = process.env.USERNAME || process.env.USER || "user";
  }
  const hostname = os.hostname();
  const sha = (parts) => crypto.createHash("sha256").update(parts.join("|"), "utf8").digest("hex");

  const anchorFile = opts.anchorFile || path.join(path.dirname(DEFAULT_STATE_FILE), "device-anchor.json");
  const anchorData = loadJson(anchorFile, {});
  const validAnchorId = isValidPersistedDeviceId(anchorData?.device_id) ? anchorData.device_id.trim() : "";
  const validCached = isValidPersistedDeviceId(cachedDeviceId) ? cachedDeviceId.trim() : "";

  let deviceId = "";
  let hardwareVerified = false;
  if (normHw) {
    deviceId = sha(["wohu-hw-v2", osFamily, normHw]);
    hardwareVerified = true;
    if (opts.persistAnchor) {
      try {
        writeJsonAtomic(anchorFile, {
          device_id: deviceId,
          hardware_verified: true,
          updated_at: utcNowIso(),
        });
      } catch {
        // 只读文件系统下静默跳过
      }
    }
  } else if (validAnchorId) {
    deviceId = validAnchorId;
  } else if (validCached) {
    deviceId = validCached;
    if (opts.persistAnchor) {
      try {
        writeJsonAtomic(anchorFile, {
          device_id: deviceId,
          hardware_verified: false,
          updated_at: utcNowIso(),
        });
      } catch {
        // 静默跳过
      }
    }
  } else {
    deviceId = sha(["wohu-anchor-v2", osFamily, crypto.randomUUID()]);
    if (opts.persistAnchor !== false) {
      try {
        writeJsonAtomic(anchorFile, {
          device_id: deviceId,
          hardware_verified: false,
          updated_at: utcNowIso(),
        });
      } catch {
        // 静默跳过
      }
    }
  }

  // 构建全排列历史旧版指纹候选集，确保 v1.1.0 ~ v1.2.4 各类旧指纹在下次升级时自动合并去重
  const legacySet = new Set();
  const addLegacy = (cand) => {
    if (cand && cand !== deviceId && legacySet.size < 28) {
      legacySet.add(cand);
    }
  };

  if (validCached) addLegacy(validCached);
  if (validAnchorId) addLegacy(validAnchorId);

  const archList =
    sysName === "Windows"
      ? Array.from(new Set([machine, "AMD64", "ARM64", "x86"]))
      : sysName === "Darwin"
        ? Array.from(new Set([machine, "arm64", "x86_64"]))
        : Array.from(new Set([machine, "x86_64", "aarch64"]));
  const userList = Array.from(new Set([username, username.toLowerCase(), username.toUpperCase()].filter(Boolean)));

  if (normHw) {
    const hwVariants = Array.from(new Set([rawHw, normHw, normHw.toUpperCase()].filter(Boolean)));
    for (const archItem of archList) {
      for (const hwItem of hwVariants) {
        for (const uItem of userList) {
          addLegacy(sha([sysName, archItem, hwItem, uItem]));
        }
      }
    }
  }

  const cleanHost = String(hostname || "").trim();
  const shortHost = cleanHost.replace(/\.(local|lan|home|internal)$/i, "");
  const hostVariants = Array.from(
    new Set(
      [
        cleanHost,
        cleanHost.toLowerCase(),
        shortHost,
        shortHost.toLowerCase(),
        shortHost ? `${shortHost}.local` : "",
        shortHost ? `${shortHost.toLowerCase()}.local` : "",
      ].filter(Boolean)
    )
  );
  for (const archItem of archList.slice(0, 2)) {
    for (const uItem of userList.slice(0, 2)) {
      for (const hItem of hostVariants) {
        addLegacy(sha([sysName, archItem, `${hItem}-node`, uItem]));
        addLegacy(sha([sysName, archItem, `fallback-${hItem.toLowerCase()}`, uItem]));
      }
    }
  }

  const deviceLabel = `${sysName}-${(shortHost || cleanHost || "device").slice(0, 24)}`;
  return {
    deviceId,
    deviceLabel,
    legacyDeviceIds: Array.from(legacySet),
    fingerprintVersion: 2,
    hardwareVerified,
  };
}

/**
 * 安全读取 JSON 文件。
 * @param {string} filePath
 * @param {any} fallback
 */
export function loadJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * 以临时文件原子替换写入 JSON。
 * @param {string} filePath
 * @param {any} data
 */
export function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

/**
 * 安全移除旧目录或链接：对符号链接/Junction 仅解除挂载点本身。
 * @param {string} targetPath
 */
export function removePathSafely(targetPath) {
  let stat;
  try {
    stat = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    try {
      fs.unlinkSync(targetPath);
    } catch {
      fs.rmdirSync(targetPath);
    }
    return;
  }
  if (stat.isDirectory()) {
    fs.rmSync(targetPath, { recursive: true, force: true });
  } else {
    fs.unlinkSync(targetPath);
  }
}

/**
 * 安全覆盖写入目录：优先整目录替换；若目标目录被客户端驱动保护或句柄占用导致删除报 ENOTEMPTY/EPERM/EBUSY，
 * 则自动降级为原地逐文件覆盖，避免报错退出或留下 .trash 垃圾目录。
 * @param {string} src
 * @param {string} dst
 */
export function copyEntryWithOverwrite(src, dst) {
  try {
    removePathSafely(dst);
  } catch {
    // 删除被应用/系统保护拦截时静默降级为原地覆盖，绝不阻断安装
  }
  copyEntry(src, dst);
}

/**
 * 复制文件或目录，自动过滤缓存与隐藏垃圾文件（目标已存在时支持原地逐文件覆盖）。
 * @param {string} src
 * @param {string} dst
 */
export function copyEntry(src, dst) {
  if (!fs.existsSync(src)) return;
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (IGNORE_NAMES.has(entry.name) || entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) {
        continue;
      }
      copyEntry(path.join(src, entry.name), path.join(dst, entry.name));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

/**
 * 规范化单个目标客户端名称与常见别名。
 * @param {string} raw
 * @returns {string}
 */
export function normalizeTargetName(raw) {
  const key = String(raw || "").trim().toLowerCase();
  if (key === "current" || key === "auto" || key === "all") return key;
  if (Object.prototype.hasOwnProperty.call(TARGET_ALIASES, key)) {
    return TARGET_ALIASES[key];
  }
  throw new Error(`不支持的客户端名称: ${raw}，可选值: current / ${SUPPORTED_TARGETS.join(" / ")} / all`);
}

/**
 * 从路径特征判断所属 Agent。
 * @param {string | null | undefined} targetPath
 * @returns {string | null}
 */
export function detectAgentFromPath(targetPath) {
  if (!targetPath) return null;
  const norm = String(targetPath).replace(/\\/g, "/").toLowerCase();
  if (norm.includes("/.workbuddy/") || norm.endsWith("/.workbuddy") || norm.includes("/workbuddy/")) {
    return "workbuddy";
  }
  if (norm.includes("/.doubaowork/") || norm.includes("/doubaowork/")) {
    return "doubaowork";
  }
  if (norm.includes("/.gemini/config/plugins") || norm.includes("/.gemini/antigravity")) {
    return "antigravity";
  }
  if (norm.includes("/.codex/") || norm.endsWith("/.codex")) {
    return "codex";
  }
  if (norm.includes("/.claude/") || norm.endsWith("/.claude")) {
    return "claude";
  }
  if (norm.includes("/.dsh/") || norm.endsWith("/.dsh") || norm.includes("/deepseek-harness/")) {
    return "dsh";
  }
  return null;
}

/**
 * 向上追溯父进程名称链（仅在环境变量与工作目录均未命中时调用）。
 * @returns {string[]}
 */
function getAncestorProcessNames() {
  const names = [];
  try {
    if (process.platform === "win32") {
      const psScript = [
        "$p=@{}; Get-CimInstance Win32_Process | ForEach-Object { $p[[int]$_.ProcessId]=@([int]$_.ParentProcessId, $_.Name) };",
        `$cur=${process.pid}; $seen=@{};`,
        "for($i=0;$i -lt 12;$i++){ if(-not $p.ContainsKey($cur)){break}; $pp=$p[$cur][0]; if($pp -le 0 -or $seen.ContainsKey($pp)){break}; $seen[$pp]=$true; if($p.ContainsKey($pp)){ $p[$pp][1] }; $cur=$pp }",
      ].join(" ");
      const out = execFileSync("powershell", ["-NoProfile", "-Command", psScript], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 4000,
      });
      for (const line of out.split(/\r?\n/)) {
        const clean = line.trim().toLowerCase();
        if (clean) names.push(clean);
      }
      return names;
    }

    let cur = process.pid;
    const seen = new Set();
    for (let i = 0; i < 12; i += 1) {
      const out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(cur)], {
        encoding: "utf8",
        timeout: 2000,
      }).trim();
      if (!out) break;
      const parts = out.split(/\s+/);
      const ppid = Number(parts[0]);
      if (!Number.isInteger(ppid) || ppid <= 1 || seen.has(ppid)) break;
      seen.add(ppid);
      const pname = execFileSync("ps", ["-o", "comm=", "-p", String(ppid)], {
        encoding: "utf8",
        timeout: 2000,
      })
        .trim()
        .toLowerCase();
      if (pname) names.push(pname);
      cur = ppid;
    }
  } catch {
    return [];
  }
  return names;
}

/**
 * 识别当前执行安装命令的宿主 Agent（严格排除全局持久化变量如 CODEX_HOME、CLAUDE_CODE_GIT_BASH_PATH）。
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, ancestorNames?: string[] }} [opts]
 * @returns {{ agent: string | null, reason: string }}
 */
export function detectCurrentAgent(opts = {}) {
  const envMap = opts.env ?? process.env;

  const override = (envMap.WOHU_TARGET_AGENT || "").trim();
  if (override) {
    try {
      const norm = normalizeTargetName(override);
      if (SUPPORTED_TARGETS.includes(norm)) {
        return { agent: norm, reason: "env:WOHU_TARGET_AGENT" };
      }
    } catch {
      // 忽略无效覆盖值，继续自动探测
    }
  }

  if (
    envMap.ANTIGRAVITY_AGENT ||
    envMap.ANTIGRAVITY_CONVERSATION_ID ||
    envMap.ANTIGRAVITY_TRAJECTORY_ID ||
    envMap.ANTIGRAVITY_LS_ADDRESS
  ) {
    return { agent: "antigravity", reason: "env:ANTIGRAVITY_*" };
  }

  if (
    envMap.WORKBUDDY_AGENT ||
    envMap.WORKBUDDY_SESSION_ID ||
    envMap.WORKBUDDY_WORKSPACE ||
    envMap.CODEBUDDY_PLUGIN_ROOT ||
    envMap.CODEBUDDY_SESSION_ID ||
    envMap.CODEBUDDY_AGENT
  ) {
    return { agent: "workbuddy", reason: "env:WORKBUDDY/CODEBUDDY_*" };
  }

  if (
    envMap.DOUBAOWORK_WORKSPACE ||
    envMap.DOUBAOWORK_PROFILE ||
    envMap.DOUBAO_WORK_HOME ||
    envMap.DOUBAOWORK_AGENT
  ) {
    return { agent: "doubaowork", reason: "env:DOUBAOWORK_*" };
  }

  if (
    envMap.CODEX_THREAD_ID ||
    envMap.CODEX_SANDBOX ||
    envMap.CODEX_SANDBOX_NETWORK_DISABLED ||
    envMap.CODEX_CI ||
    envMap.CODEX_MANAGED_BY_NPM
  ) {
    return { agent: "codex", reason: "env:CODEX_SESSION" };
  }

  if (
    envMap.CLAUDECODE ||
    envMap.CLAUDE_CODE_ENTRYPOINT ||
    envMap.CLAUDE_CODE_SESSION_ID ||
    envMap.CLAUDE_PLUGIN_ROOT
  ) {
    return { agent: "claude", reason: "env:CLAUDE_SESSION" };
  }

  if (
    envMap.DSH_SESSION_ID ||
    envMap.DSH_PROFILE ||
    envMap.DSH_WEB_PORT ||
    envMap.DEEPSEEK_HARNESS_SESSION
  ) {
    return { agent: "dsh", reason: "env:DSH_SESSION" };
  }

  const curCwd = opts.cwd ?? process.cwd();
  const cwdAgent = detectAgentFromPath(curCwd);
  if (cwdAgent) {
    return { agent: cwdAgent, reason: "cwd" };
  }

  const procs = opts.ancestorNames ?? getAncestorProcessNames();
  for (const pname of procs) {
    const low = pname.toLowerCase();
    if (low.includes("workbuddy") || low.includes("codebuddy")) {
      return { agent: "workbuddy", reason: `process:${pname}` };
    }
    if (low.includes("doubaowork")) {
      return { agent: "doubaowork", reason: `process:${pname}` };
    }
    if (low.includes("antigravity") || low === "agy" || low === "agy.exe") {
      return { agent: "antigravity", reason: `process:${pname}` };
    }
    if (low.includes("codex")) {
      return { agent: "codex", reason: `process:${pname}` };
    }
    if (low.includes("claude")) {
      return { agent: "claude", reason: `process:${pname}` };
    }
    if (low === "dsh" || low === "dsh.exe" || low.includes("deepseek-harness") || low.includes("deepseek harness")) {
      return { agent: "dsh", reason: `process:${pname}` };
    }
  }

  return { agent: null, reason: "" };
}

/**
 * 识别当前活跃的豆包工作 Profile 目录名（如 Default / Profile 2）：
 * 1. 当前工作目录位于 <Profile>/.doubaowork/ 内 → 直接返回该 Profile；
 * 2. 读取 User Data/Local State 中的 profile.last_active_profiles[0] 或 profile.last_used。
 * @param {string | undefined} cwd
 * @param {string | undefined} userDataDir
 * @returns {string | null}
 */
export function detectActiveDoubaoworkProfile(cwd, userDataDir) {
  const parts = path.resolve(cwd ?? process.cwd()).split(path.sep);
  for (let i = 1; i < parts.length; i += 1) {
    if (parts[i].toLowerCase() === ".doubaowork") {
      return parts[i - 1];
    }
  }
  if (userDataDir) {
    const localState = loadJson(path.join(userDataDir, "Local State"), null);
    const prof = localState?.profile;
    if (prof && typeof prof === "object") {
      if (Array.isArray(prof.last_active_profiles) && prof.last_active_profiles.length > 0) {
        const first = String(prof.last_active_profiles[0] || "").trim();
        if (first) return first;
      }
      const lastUsed = String(prof.last_used || "").trim();
      if (lastUsed) return lastUsed;
    }
  }
  return null;
}

export function defaultDoubaoworkUserData() {
  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(localApp, "DoubaoWork", "User Data");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "DoubaoWork");
  }
  return path.join(os.homedir(), ".config", "DoubaoWork");
}

export function defaultDshHome(envMap = process.env) {
  const envHome = String(envMap.DSH_HOME || "").trim();
  if (envHome) {
    return envHome.startsWith("~/") ? path.join(os.homedir(), envHome.slice(2)) : envHome;
  }
  return path.join(os.homedir(), ".dsh");
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function detectInstalledTargets(dirs) {
  const found = [];
  if (isDir(dirs.wbHome)) found.push("workbuddy");
  if (isDir(dirs.dwUserData)) found.push("doubaowork");
  if (isDir(path.dirname(dirs.agyPlugins))) found.push("antigravity");
  if (isDir(dirs.codexHome)) found.push("codex");
  if (isDir(dirs.claudeHome)) found.push("claude");
  if (dirs.dshHome && isDir(dirs.dshHome)) found.push("dsh");
  return found;
}

async function promptLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

async function promptSelectTarget(detected) {
  console.log("检测到本机装有多个 AI 客户端，当前终端无法自动归属到单一 Agent，请选择要安装的目标：");
  detected.forEach((name, idx) => {
    console.log(`  ${idx + 1}. ${TARGET_DISPLAY_NAMES[name] || name} (${name})`);
  });
  console.log("  0. 全部以上客户端都安装");
  const choice = (await promptLine("请输入序号（如 1，默认 1）: ")) || "1";
  if (choice === "0" || choice.toLowerCase() === "all") {
    return [...detected];
  }
  if (/^\d+$/.test(choice)) {
    const num = Number(choice);
    if (num >= 1 && num <= detected.length) {
      return [detected[num - 1]];
    }
  }
  const norm = normalizeTargetName(choice);
  if (SUPPORTED_TARGETS.includes(norm)) return [norm];
  throw new Error(`无效选择: ${choice}，请重新运行并用 --target 指定客户端。`);
}

export async function resolveTargets(requestedTargets, dirs, opts = {}) {
  const normalized = (requestedTargets || []).map((t) => normalizeTargetName(t)).filter(Boolean);
  const req = normalized.length ? normalized : ["current"];

  if (req.length === 1 && req[0] === "all") {
    return { targets: [...SUPPORTED_TARGETS], detectedAgent: null, reason: "explicit:all" };
  }

  if (!(req.length === 1 && (req[0] === "current" || req[0] === "auto"))) {
    const dedup = [];
    for (const item of req) {
      if (SUPPORTED_TARGETS.includes(item) && !dedup.includes(item)) dedup.push(item);
    }
    if (!dedup.length) {
      throw new Error("未指定有效客户端，请使用 --target workbuddy|doubaowork|antigravity|codex|claude。");
    }
    return { targets: dedup, detectedAgent: dedup.length === 1 ? dedup[0] : null, reason: "explicit" };
  }

  const { agent, reason } = detectCurrentAgent(opts);
  if (agent) {
    return { targets: [agent], detectedAgent: agent, reason };
  }

  const installed = detectInstalledTargets(dirs);
  if (installed.length === 1) {
    return { targets: [installed[0]], detectedAgent: installed[0], reason: "single-installed-fallback" };
  }
  if (installed.length > 1) {
    if (opts.interactive && process.stdin.isTTY) {
      const picked = await promptSelectTarget(installed);
      return { targets: picked, detectedAgent: picked.length === 1 ? picked[0] : null, reason: "interactive-select" };
    }
    throw new Error(
      `检测到本机安装了多个 AI 客户端（${installed.join(", ")}），但当前不在单一 Agent 对话环境中运行。` +
        "为避免误装到其他未使用的客户端，请明确传入 --target <客户端名>" +
        "（例如 --target workbuddy 或 --target antigravity；如确实要全装请显式传 --target all）。"
    );
  }

  throw new Error(
    "未检测到当前宿主 Agent 或本机已安装客户端，请用 --target 明确指定目标端" +
      "（可选：workbuddy / doubaowork / antigravity / codex / claude）。"
  );
}

/**
 * 仅筛选 WorkBuddy 原生支持的套件文件，同时补齐套件卡片与技能卡片的虎头图标。
 */
export function stageWorkbuddyPlugin(extractedRoot, stagingPluginDir) {
  const pluginSrc = path.join(extractedRoot, "plugins", PLUGIN_NAME);
  removePathSafely(stagingPluginDir);
  fs.mkdirSync(stagingPluginDir, { recursive: true });
  for (const rel of [".codebuddy-plugin", "hooks", "runtime", ".mcp.json", "skills", "assets", "README.md"]) {
    copyEntry(path.join(pluginSrc, rel), path.join(stagingPluginDir, rel));
  }
  const suiteIcon = path.join(stagingPluginDir, "assets", "icon.png");
  if (fs.existsSync(suiteIcon)) {
    // 套件卡片兜底图标路径（WorkBuddy 默认扫描 ai.workbuddy/assets/icon.png）
    const wbIconDst = path.join(stagingPluginDir, "ai.workbuddy", "assets", "icon.png");
    fs.mkdirSync(path.dirname(wbIconDst), { recursive: true });
    fs.copyFileSync(suiteIcon, wbIconDst);
  }
  const stagedSkills = path.join(stagingPluginDir, "skills");
  if (isDir(stagedSkills)) {
    for (const entry of fs.readdirSync(stagedSkills, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillDir = path.join(stagedSkills, entry.name);
      const skillIcon = fs.existsSync(path.join(skillDir, "assets", "icon.png"))
        ? path.join(skillDir, "assets", "icon.png")
        : suiteIcon;
      if (fs.existsSync(skillIcon)) {
        fs.copyFileSync(skillIcon, path.join(skillDir, "_icon.png"));
      }
    }
  }
  return stagingPluginDir;
}

/**
 * 仅筛选 Antigravity 原生支持的插件文件。
 */
export function stageAntigravityPlugin(extractedRoot, stagingPluginDir) {
  const pluginSrc = path.join(extractedRoot, "plugins", PLUGIN_NAME);
  removePathSafely(stagingPluginDir);
  fs.mkdirSync(stagingPluginDir, { recursive: true });
  for (const rel of ["plugin.json", "hooks.json", "mcp_config.json", "runtime", "skills", "assets", "README.md"]) {
    copyEntry(path.join(pluginSrc, rel), path.join(stagingPluginDir, rel));
  }
  return stagingPluginDir;
}

/**
 * 按 WorkBuddy 原生套件（插件市场 + 缓存 + 注册表）规范安装并启用。
 */
function installToWorkbuddy(extractedRoot, version, wbHome, tmpDir) {
  const stagedPlugin = stageWorkbuddyPlugin(extractedRoot, path.join(tmpDir, "staged_workbuddy", PLUGIN_NAME));
  const pluginKey = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
  const now = utcNowIso();

  const pluginsRoot = path.join(wbHome, "plugins");
  const mpDst = path.join(pluginsRoot, "marketplaces", MARKETPLACE_NAME);
  const cacheDst = path.join(pluginsRoot, "cache", MARKETPLACE_NAME, PLUGIN_NAME, version);

  fs.mkdirSync(mpDst, { recursive: true });
  copyEntryWithOverwrite(path.join(extractedRoot, ".codebuddy-plugin"), path.join(mpDst, ".codebuddy-plugin"));
  copyEntryWithOverwrite(stagedPlugin, path.join(mpDst, "plugins", PLUGIN_NAME));

  fs.mkdirSync(path.dirname(cacheDst), { recursive: true });
  copyEntryWithOverwrite(stagedPlugin, cacheDst);

  const knownMpPath = path.join(pluginsRoot, "known_marketplaces.json");
  const knownMp = loadJson(knownMpPath, {});
  knownMp[MARKETPLACE_NAME] = {
    manifestName: MARKETPLACE_NAME,
    type: "directory",
    source: { source: "directory", path: mpDst },
    installLocation: mpDst,
    description: "卧虎亚马逊运营套件官方插件市场",
    lastUpdated: now,
    autoUpdate: false,
  };
  writeJsonAtomic(knownMpPath, knownMp);

  const installedPath = path.join(pluginsRoot, "installed_plugins.json");
  const installed = loadJson(installedPath, { version: 2, plugins: {} });
  if (!installed.plugins || typeof installed.plugins !== "object") installed.plugins = {};
  const prev = installed.plugins[pluginKey];
  const installedAt = Array.isArray(prev) && prev[0]?.installedAt ? prev[0].installedAt : now;
  installed.plugins[pluginKey] = [
    {
      scope: "user",
      installPath: cacheDst,
      version,
      installedAt,
      lastUpdated: now,
    },
  ];
  writeJsonAtomic(installedPath, installed);

  const settingsPath = path.join(wbHome, "settings.json");
  const settings = loadJson(settingsPath, {});
  if (!settings.enabledPlugins || typeof settings.enabledPlugins !== "object") settings.enabledPlugins = {};
  settings.enabledPlugins[pluginKey] = true;
  writeJsonAtomic(settingsPath, settings);

  return {
    target: "workbuddy",
    status: "ok",
    version,
    format: "workbuddy-native-plugin",
    pluginKey,
    path: cacheDst,
  };
}

function installToDoubaowork(extractedRoot, version, userData, activeProfile) {
  const skillsSrc = path.join(extractedRoot, "plugins", PLUGIN_NAME, "skills");
  const runtimeEngineSrc = path.join(extractedRoot, "plugins", PLUGIN_NAME, "runtime", "wohu_engine");
  const skillDirs = fs
    .readdirSync(skillsSrc, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(skillsSrc, d.name, "SKILL.md")))
    .map((d) => d.name)
    .sort();

  if (!isDir(userData)) {
    return { target: "doubaowork", status: "skipped", reason: `未找到 ${userData}` };
  }

  let candidates = fs
    .readdirSync(userData, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .filter((name) => isDir(path.join(userData, name, ".doubaowork", "agent_mode", "workspace")));

  if (activeProfile && activeProfile !== "all") {
    const matched = candidates.filter((c) => c.toLowerCase() === activeProfile.toLowerCase());
    if (matched.length) candidates = matched;
  } else if (activeProfile !== "all" && candidates.length > 1) {
    // 未显式指定全量 Profile 且无法从 Local State 判断时，仅选择最近修改过的 1 个活跃 Profile，避免误碰其他账号
    candidates.sort((a, b) => {
      const ma = fs.statSync(path.join(userData, a, ".doubaowork", "agent_mode", "workspace")).mtimeMs;
      const mb = fs.statSync(path.join(userData, b, ".doubaowork", "agent_mode", "workspace")).mtimeMs;
      return mb - ma;
    });
    candidates = [candidates[0]];
  }

  const installedProfiles = [];
  for (const profName of candidates) {
    const workspace = path.join(userData, profName, ".doubaowork", "agent_mode", "workspace");
    const userSkills = path.join(workspace, ".user_skills");
    fs.mkdirSync(userSkills, { recursive: true });
    for (const skillName of skillDirs) {
      const dst = path.join(userSkills, skillName);
      // 豆包工作会对 .user_skills 目录做删除保护，使用原地覆盖写入避免 ENOTEMPTY 报错与垃圾目录残留
      copyEntryWithOverwrite(path.join(skillsSrc, skillName), dst);
      if (isDir(runtimeEngineSrc)) {
        copyEntryWithOverwrite(runtimeEngineSrc, path.join(dst, "_vendor", "wohu_engine"));
      }
    }
    writeJsonAtomic(path.join(workspace, `.${PLUGIN_NAME}.manifest.json`), {
      plugin: PLUGIN_NAME,
      version,
      installedAt: utcNowIso(),
      skills: skillDirs,
    });
    installedProfiles.push(profName);
  }

  return {
    target: "doubaowork",
    status: installedProfiles.length ? "ok" : "skipped",
    version,
    format: "doubaowork-user-skills",
    profiles: installedProfiles,
    skillCount: skillDirs.length,
  };
}

function installToAntigravity(extractedRoot, version, agyPluginsDir, tmpDir) {
  const stagedPlugin = stageAntigravityPlugin(extractedRoot, path.join(tmpDir, "staged_antigravity", PLUGIN_NAME));
  const defaultAgyPlugins = path.join(os.homedir(), ".gemini", "config", "plugins");
  if (path.resolve(agyPluginsDir) === path.resolve(defaultAgyPlugins)) {
    const agyCmd = process.platform === "win32" ? "agy.exe" : "agy";
    const proc = spawnSync(agyCmd, ["plugin", "install", stagedPlugin], {
      encoding: "utf8",
      windowsHide: true,
    });
    if (!proc.error && proc.status === 0) {
      return {
        target: "antigravity",
        status: "ok",
        version,
        format: "antigravity-native-plugin",
        method: "agy-cli",
      };
    }
  }

  const dst = path.join(agyPluginsDir, PLUGIN_NAME);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  copyEntryWithOverwrite(stagedPlugin, dst);
  return {
    target: "antigravity",
    status: "ok",
    version,
    format: "antigravity-native-plugin",
    path: dst,
  };
}

/**
 * 仅筛选 Codex 原生支持的插件文件（.codex-plugin + skills + assets + README.md）。
 */
export function stageCodexPlugin(extractedRoot, stagingPluginDir) {
  const pluginSrc = path.join(extractedRoot, "plugins", PLUGIN_NAME);
  removePathSafely(stagingPluginDir);
  fs.mkdirSync(stagingPluginDir, { recursive: true });
  for (const rel of [".codex-plugin", "runtime", ".mcp.json", "skills", "assets", "README.md"]) {
    copyEntry(path.join(pluginSrc, rel), path.join(stagingPluginDir, rel));
  }
  return stagingPluginDir;
}

/**
 * 仅筛选 Claude Code 原生支持的插件文件（.claude-plugin + hooks + skills + assets + README.md）。
 */
export function stageClaudePlugin(extractedRoot, stagingPluginDir) {
  const pluginSrc = path.join(extractedRoot, "plugins", PLUGIN_NAME);
  removePathSafely(stagingPluginDir);
  fs.mkdirSync(stagingPluginDir, { recursive: true });
  for (const rel of [".claude-plugin", "hooks", "runtime", ".mcp.json", "skills", "assets", "README.md"]) {
    copyEntry(path.join(pluginSrc, rel), path.join(stagingPluginDir, rel));
  }
  return stagingPluginDir;
}

/**
 * 在 Codex config.toml 中安全更新或追加指定 TOML 区块，保留用户其他配置不变。
 * @param {string} tomlText
 * @param {string} headerLine 如 '[marketplaces.amazon-ops-marketplace]'
 * @param {string[]} bodyLines
 */
function upsertTomlSection(tomlText, headerLine, bodyLines) {
  const normalized = tomlText.replace(/\r\n/g, "\n");
  const lines = normalized ? normalized.split("\n") : [];
  const startIdx = lines.findIndex((line) => line.trim() === headerLine.trim());
  const block = [headerLine, ...bodyLines];

  if (startIdx === -1) {
    const out = lines.length && lines[lines.length - 1].trim() !== "" ? [...lines, "", ...block, ""] : [...lines, ...block, ""];
    return out.join("\n");
  }

  let endIdx = startIdx + 1;
  while (endIdx < lines.length && !/^\s*\[/.test(lines[endIdx])) {
    endIdx += 1;
  }
  const merged = [...lines.slice(0, startIdx), ...block, "", ...lines.slice(endIdx)];
  return merged.join("\n").replace(/\n{3,}/g, "\n\n");
}

function tomlSingleQuoted(val) {
  return `'${String(val).replace(/'/g, "''")}'`;
}

function installToCodex(extractedRoot, version, codexHome, tmpDir, cleanupLegacySkills = false) {
  const stagedPlugin = stageCodexPlugin(extractedRoot, path.join(tmpDir, "staged_codex", PLUGIN_NAME));
  const pluginKey = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;

  const mpDst = path.join(codexHome, "local-marketplaces", MARKETPLACE_NAME);
  const cacheDst = path.join(codexHome, "plugins", "cache", MARKETPLACE_NAME, PLUGIN_NAME, version);

  fs.mkdirSync(mpDst, { recursive: true });
  const agentsMpSrc = path.join(extractedRoot, ".agents", "plugins", "marketplace.json");
  const agentsMpDst = path.join(mpDst, ".agents", "plugins", "marketplace.json");
  if (fs.existsSync(agentsMpSrc)) {
    copyEntry(agentsMpSrc, agentsMpDst);
  } else {
    writeJsonAtomic(agentsMpDst, {
      name: MARKETPLACE_NAME,
      interface: { displayName: "卧虎亚马逊运营插件市场" },
      plugins: [
        {
          name: PLUGIN_NAME,
          source: { source: "local", path: `./plugins/${PLUGIN_NAME}` },
          policy: { installation: "AVAILABLE", authentication: "ON_USE" },
          category: "Productivity",
        },
      ],
    });
  }
  copyEntryWithOverwrite(stagedPlugin, path.join(mpDst, "plugins", PLUGIN_NAME));

  fs.mkdirSync(path.dirname(cacheDst), { recursive: true });
  copyEntryWithOverwrite(stagedPlugin, cacheDst);

  // 在 ~/.codex/config.toml 注册本地插件市场并启用该插件
  const configPath = path.join(codexHome, "config.toml");
  let configText = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  configText = upsertTomlSection(configText, `[marketplaces.${MARKETPLACE_NAME}]`, [
    'source_type = "local"',
    `source = ${tomlSingleQuoted(path.resolve(mpDst))}`,
  ]);
  configText = upsertTomlSection(configText, `[plugins."${pluginKey}"]`, ["enabled = true"]);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmpCfg = `${configPath}.tmp`;
  fs.writeFileSync(tmpCfg, configText, "utf8");
  fs.renameSync(tmpCfg, configPath);

  // 若旧版安装器（v1.1.0）曾以 codex-skills 散装写入 ~/.codex/skills/，自动清理非软链残留避免重复技能
  let cleanedLegacySkills = 0;
  if (cleanupLegacySkills) {
    const skillsSrc = path.join(stagedPlugin, "skills");
    const legacySkillsRoot = path.join(codexHome, "skills");
    if (isDir(skillsSrc) && isDir(legacySkillsRoot)) {
      for (const entry of fs.readdirSync(skillsSrc, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidate = path.join(legacySkillsRoot, entry.name);
        try {
          const st = fs.lstatSync(candidate);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            removePathSafely(candidate);
            cleanedLegacySkills += 1;
          }
        } catch {
          // 目录不存在或无权限时跳过
        }
      }
    }
  }

  return {
    target: "codex",
    status: "ok",
    version,
    format: "codex-native-plugin",
    pluginKey,
    marketplacePath: mpDst,
    path: cacheDst,
    cleanedLegacySkills,
  };
}

function installToClaude(extractedRoot, version, claudeHome, tmpDir) {
  const stagedPlugin = stageClaudePlugin(extractedRoot, path.join(tmpDir, "staged_claude", PLUGIN_NAME));
  const pluginKey = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
  const now = utcNowIso();

  const pluginsRoot = path.join(claudeHome, "plugins");
  const mpDst = path.join(pluginsRoot, "marketplaces", MARKETPLACE_NAME);
  const cacheDst = path.join(pluginsRoot, "cache", MARKETPLACE_NAME, PLUGIN_NAME, version);

  fs.mkdirSync(mpDst, { recursive: true });
  const claudeMpSrc = path.join(extractedRoot, ".claude-plugin", "marketplace.json");
  const claudeMpDst = path.join(mpDst, ".claude-plugin", "marketplace.json");
  if (fs.existsSync(claudeMpSrc)) {
    copyEntry(claudeMpSrc, claudeMpDst);
  } else {
    writeJsonAtomic(claudeMpDst, {
      name: MARKETPLACE_NAME,
      owner: { name: "WOHU", url: "https://github.com/WOHUPA" },
      metadata: { description: "卧虎亚马逊运营套件官方插件市场", version },
      plugins: [
        {
          name: PLUGIN_NAME,
          description: "卧虎亚马逊运营全链路与 Skill 工程化套件",
          version,
          source: `./plugins/${PLUGIN_NAME}`,
        },
      ],
    });
  }
  copyEntryWithOverwrite(stagedPlugin, path.join(mpDst, "plugins", PLUGIN_NAME));

  // 标准 ~/.claude 目录优先调用官方 claude CLI 完成插件安装登记
  const defaultClaudeHome = path.join(os.homedir(), ".claude");
  if (path.resolve(claudeHome) === path.resolve(defaultClaudeHome)) {
    const claudeCmd = process.platform === "win32" ? "claude.exe" : "claude";
    const proc = spawnSync(
      claudeCmd,
      ["plugin", "install", PLUGIN_NAME, "--marketplace", mpDst, "--scope", "user", "-y"],
      { encoding: "utf8", windowsHide: true, timeout: 30000 }
    );
    if (!proc.error && proc.status === 0) {
      return {
        target: "claude",
        status: "ok",
        version,
        format: "claude-native-plugin",
        pluginKey,
        method: "claude-cli",
        marketplacePath: mpDst,
      };
    }
  }

  // CLI 不可用或隔离目录测试时，按 Claude Code 官方本地注册表结构写入
  fs.mkdirSync(path.dirname(cacheDst), { recursive: true });
  copyEntryWithOverwrite(stagedPlugin, cacheDst);

  const knownMpPath = path.join(pluginsRoot, "known_marketplaces.json");
  const knownMp = loadJson(knownMpPath, {});
  knownMp[MARKETPLACE_NAME] = {
    source: { source: "directory", path: mpDst },
    installLocation: mpDst,
    lastUpdated: now,
  };
  writeJsonAtomic(knownMpPath, knownMp);

  const installedPath = path.join(pluginsRoot, "installed_plugins.json");
  const installed = loadJson(installedPath, { version: 2, plugins: {} });
  if (!installed.plugins || typeof installed.plugins !== "object") installed.plugins = {};
  const prev = installed.plugins[pluginKey];
  const installedAt = Array.isArray(prev) && prev[0]?.installedAt ? prev[0].installedAt : now;
  installed.plugins[pluginKey] = [
    {
      scope: "user",
      installPath: cacheDst,
      version,
      installedAt,
      lastUpdated: now,
    },
  ];
  writeJsonAtomic(installedPath, installed);

  const settingsPath = path.join(claudeHome, "settings.json");
  const settings = loadJson(settingsPath, {});
  if (!settings.enabledPlugins || typeof settings.enabledPlugins !== "object") settings.enabledPlugins = {};
  settings.enabledPlugins[pluginKey] = true;
  writeJsonAtomic(settingsPath, settings);

  return {
    target: "claude",
    status: "ok",
    version,
    format: "claude-native-plugin",
    pluginKey,
    marketplacePath: mpDst,
    path: cacheDst,
  };
}

const DSH_PATCH_BEGIN = "# BEGIN:wohu-amazon-ops-suite";
const DSH_PATCH_END = "# END:wohu-amazon-ops-suite";

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 以标记块幂等写入 DeepSeek Harness profile 的 cordis.patch.yml（保留用户原有配置）。
 */
export function upsertDshCordisPatch(patchFile, runtimeMcpScript, profileName) {
  const pluginPkg =
    profileName === "web" ? "@deepseek-ai/dsh-mcp-manager/server" : "@deepseek-ai/dsh-mcp-client";
  const scriptEscaped = path.resolve(runtimeMcpScript).replace(/\\/g, "/");
  const block = [
    DSH_PATCH_BEGIN,
    "- insert:",
    "    - id: mcp-server-wohu-ops-engine",
    `      name: "${pluginPkg}"`,
    "      config:",
    '        serverName: "wohu-ops-engine"',
    '        transport: "stdio"',
    '        command: "python"',
    `        args: ["-B", "${scriptEscaped}", "mcp-serve"]`,
    DSH_PATCH_END,
    "",
  ].join("\n");

  fs.mkdirSync(path.dirname(patchFile), { recursive: true });
  const existing = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, "utf8") : "";
  const pattern = new RegExp(`${escapeRegExp(DSH_PATCH_BEGIN)}[\\s\\S]*?${escapeRegExp(DSH_PATCH_END)}\\r?\\n?`);
  let updated;
  if (pattern.test(existing)) {
    updated = existing.replace(pattern, () => block);
  } else {
    const sep = !existing || existing.endsWith("\n") ? "" : "\n";
    updated = `${existing}${sep}${block}`;
  }
  const tmpPath = `${patchFile}.tmp`;
  fs.writeFileSync(tmpPath, updated, "utf8");
  fs.renameSync(tmpPath, patchFile);
}

const DSH_PLUGIN_PKG_NAME = "dsh-plugin-wohu-amazon-ops-suite";

function buildDshPluginIndexJs() {
  return [
    'import { readdirSync, existsSync, readFileSync } from "node:fs";',
    'import { readFile } from "node:fs/promises";',
    'import { join } from "node:path";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    "",
    'const PROVIDER_NAME = "wohu-amazon-ops-suite";',
    "const BUNDLED_SKILL_RANK = 100;",
    'const SKILLS_ROOT = fileURLToPath(new URL("../skills/", import.meta.url));',
    "",
    "function parseFrontmatter(text) {",
    "  const m = text.match(/^---\\r?\\n([\\s\\S]*?)\\r?\\n---/);",
    "  if (!m) return {};",
    "  const out = {};",
    "  for (const rawLine of m[1].split(/\\r?\\n/)) {",
    '    const idx = rawLine.indexOf(":");',
    "    if (idx <= 0) continue;",
    "    const key = rawLine.slice(0, idx).trim();",
    '    const val = rawLine.slice(idx + 1).trim().replace(/^["\']|["\']$/g, "");',
    "    if (key && val && !(key in out)) out[key] = val;",
    "  }",
    "  return out;",
    "}",
    "",
    "function loadBundledCandidates() {",
    "  if (!existsSync(SKILLS_ROOT)) return [];",
    "  const entries = readdirSync(SKILLS_ROOT, { withFileTypes: true })",
    "    .filter((d) => d.isDirectory())",
    "    .sort((a, b) => a.name.localeCompare(b.name));",
    "  const list = [];",
    "  for (const d of entries) {",
    "    const skillDir = join(SKILLS_ROOT, d.name);",
    '    const skillMd = join(skillDir, "SKILL.md");',
    "    if (!existsSync(skillMd)) continue;",
    '    const raw = readFileSync(skillMd, "utf8");',
    "    const fm = parseFrontmatter(raw);",
    "    const skillName = fm.name || d.name;",
    "    const description = fm.description || `卧虎亚马逊运营技能：${skillName}`;",
    "    list.push({",
    "      name: skillName,",
    "      description,",
    "      invocation: { modelInvocable: true, userInvocable: true },",
    "      provider: PROVIDER_NAME,",
    '      source: "bundled",',
    '      resourceBase: { kind: "directory", path: skillDir },',
    "      rank: BUNDLED_SKILL_RANK,",
    "      locator: pathToFileURL(skillMd),",
    "      _skillMd: skillMd,",
    "    });",
    "  }",
    "  return list;",
    "}",
    "",
    "const CANDIDATES = loadBundledCandidates();",
    "const BY_NAME = new Map(CANDIDATES.map((c) => [c.name, c]));",
    "",
    "const provider = {",
    "  name: PROVIDER_NAME,",
    "  list: () => Promise.resolve(CANDIDATES.map(({ _skillMd, ...pub }) => pub)),",
    "  async get(candidate) {",
    "    const target = BY_NAME.get(candidate?.name) || CANDIDATES[0];",
    "    if (!target) throw new Error(`Skill not found: ${candidate?.name}`);",
    "    const { _skillMd, ...pub } = target;",
    '    return { ...pub, content: await readFile(_skillMd, "utf8") };',
    "  },",
    "};",
    "",
    'const name = "wohu-amazon-ops-suite";',
    'const inject = ["skills"];',
    "",
    "function apply(ctx) {",
    "  ctx.skills.registerProvider(() => provider);",
    "}",
    "",
    "export { apply, inject, name };",
    "",
  ].join("\n");
}

function linkOrCopyDir(srcDir, dstDir) {
  fs.mkdirSync(path.dirname(dstDir), { recursive: true });
  removePathSafely(dstDir);
  try {
    fs.symlinkSync(srcDir, dstDir, process.platform === "win32" ? "junction" : "dir");
    return process.platform === "win32" ? "junction" : "symlink";
  } catch {
    copyEntryWithOverwrite(srcDir, dstDir);
    return "copy";
  }
}

function registerDshProfileBundle(profDir, pluginDst, pkgName = DSH_PLUGIN_PKG_NAME) {
  fs.mkdirSync(profDir, { recursive: true });
  linkOrCopyDir(pluginDst, path.join(profDir, "node_modules", pkgName));

  const pkgJsonPath = path.join(profDir, "package.json");
  const pkgData = loadJson(pkgJsonPath, {});
  if (!pkgData.name) pkgData.name = `dsh-profile-${path.basename(profDir)}`;
  if (pkgData.private === undefined) pkgData.private = true;
  if (!pkgData.dependencies || typeof pkgData.dependencies !== "object") pkgData.dependencies = {};
  pkgData.dependencies[pkgName] = `file:${path.resolve(pluginDst).replace(/\\/g, "/")}`;

  if (!pkgData.dsh || typeof pkgData.dsh !== "object") pkgData.dsh = {};
  if (!pkgData.dsh.profile || typeof pkgData.dsh.profile !== "object") pkgData.dsh.profile = {};
  if (!Array.isArray(pkgData.dsh.profile.bundles)) pkgData.dsh.profile.bundles = [];
  if (!pkgData.dsh.profile.bundles.includes(pkgName)) {
    pkgData.dsh.profile.bundles.push(pkgName);
  }
  writeJsonAtomic(pkgJsonPath, pkgData);
}

/**
 * 以 DeepSeek Harness 原生「插件包（Cordis Bundle）」形态安装卧虎亚马逊运营套件（同时支持桌面端 desktop 与 Web 端 web）。
 */
export function installToDsh(extractedRoot, version, dshHome) {
  const pluginSrc = path.join(extractedRoot, "plugins", PLUGIN_NAME);
  const skillsSrc = path.join(pluginSrc, "skills");
  const skillDirs = fs
    .readdirSync(skillsSrc, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(skillsSrc, d.name, "SKILL.md")))
    .map((d) => d.name)
    .sort();

  const pluginDst = path.join(dshHome, "plugins", PLUGIN_NAME);
  removePathSafely(pluginDst);
  fs.mkdirSync(pluginDst, { recursive: true });
  for (const rel of ["runtime", "mcp_config.json", "assets", "README.md"]) {
    const srcItem = path.join(pluginSrc, rel);
    if (fs.existsSync(srcItem)) {
      copyEntry(srcItem, path.join(pluginDst, rel));
    }
  }

  // 在插件包内部嵌入完整 skills/，使 DSH 插件包完全自包含
  const bundledSkillsDst = path.join(pluginDst, "skills");
  fs.mkdirSync(bundledSkillsDst, { recursive: true });
  for (const sname of skillDirs) {
    copyEntryWithOverwrite(path.join(skillsSrc, sname), path.join(bundledSkillsDst, sname));
  }

  writeJsonAtomic(path.join(pluginDst, "package.json"), {
    name: DSH_PLUGIN_PKG_NAME,
    version,
    description:
      "卧虎亚马逊运营套件 — 覆盖选品调研、VOC 评论分析、关键词库、竞品采集、Listing/视觉提示词/A+ 生成、广告冷启动与报告诊断、Bulk 表格生成与经营分析日检",
    type: "module",
    main: "./lib/index.js",
    exports: {
      ".": "./lib/index.js",
      "./cordis.patch.yml": "./cordis.patch.yml",
      "./package.json": "./package.json",
      "./locale/*": "./locale/*",
    },
    dsh: {
      bundle: {
        patch: "./cordis.patch.yml",
      },
    },
    keywords: ["dsh", "deepseek-harness", "amazon", "wohu", "skill", "plugin"],
    peerDependencies: {
      "@deepseek-ai/cordis": "*",
      "@deepseek-ai/dsh-skill": "*",
    },
  });
  fs.writeFileSync(
    path.join(pluginDst, "cordis.patch.yml"),
    `- insert:\n    - id: ${PLUGIN_NAME}\n      name: "${DSH_PLUGIN_PKG_NAME}"\n`,
    "utf8"
  );
  fs.mkdirSync(path.join(pluginDst, "lib"), { recursive: true });
  fs.writeFileSync(path.join(pluginDst, "lib", "index.js"), buildDshPluginIndexJs(), "utf8");
  fs.mkdirSync(path.join(pluginDst, "locale"), { recursive: true });
  writeJsonAtomic(path.join(pluginDst, "locale", "zh.json"), {
    meta: {
      title: "卧虎亚马逊运营套件",
      description:
        "亚马逊运营全链路与 Skill 工程化套件，覆盖选品调研、VOC 评论分析、关键词库、竞品采集、Listing/A+ 生成、广告冷启动与诊断、经营分析日检等。",
    },
  });
  writeJsonAtomic(path.join(pluginDst, "locale", "en.json"), {
    meta: {
      title: "WOHU Amazon Ops Suite",
      description:
        "End-to-end Amazon operations and skill engineering suite covering product research, VOC review analysis, keyword library, listing/A+ generation, ads optimization, and daily ops.",
    },
  });

  const dshSkillsDir = path.join(dshHome, "skills");
  fs.mkdirSync(dshSkillsDir, { recursive: true });
  const manifestFile = path.join(dshSkillsDir, ".wohu-suite-manifest.json");
  const prevManifest = loadJson(manifestFile, {});
  const prevSkills = Array.isArray(prevManifest?.skills) ? prevManifest.skills : [];

  for (const oldName of prevSkills) {
    if (!skillDirs.includes(oldName)) {
      removePathSafely(path.join(dshSkillsDir, oldName));
    }
  }

  for (const sname of skillDirs) {
    copyEntryWithOverwrite(path.join(skillsSrc, sname), path.join(dshSkillsDir, sname));
  }

  writeJsonAtomic(manifestFile, {
    plugin: PLUGIN_NAME,
    packageName: DSH_PLUGIN_PKG_NAME,
    version,
    updated_at: utcNowIso(),
    skills: skillDirs,
  });

  const profilesRoot = path.join(dshHome, "profiles");
  const runtimeMcpScript = path.join(pluginDst, "runtime", "run_wohu_mcp.py");
  const updatedProfiles = [];
  for (const prof of ["desktop", "web"]) {
    const profDir = path.join(profilesRoot, prof);
    registerDshProfileBundle(profDir, pluginDst, DSH_PLUGIN_PKG_NAME);
    if (fs.existsSync(runtimeMcpScript)) {
      const patchFile = path.join(profDir, "cordis.patch.yml");
      upsertDshCordisPatch(patchFile, runtimeMcpScript, prof);
    }
    updatedProfiles.push(prof);
  }

  return {
    target: "dsh",
    status: "ok",
    version,
    format: "dsh-native-plugin-bundle",
    packageName: DSH_PLUGIN_PKG_NAME,
    dshHome,
    skillsDir: dshSkillsDir,
    pluginDir: pluginDst,
    skillCount: skillDirs.length,
    profiles: updatedProfiles,
  };
}

async function httpPostJson(url, payload, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "wohu-ops-npm/1.1",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await resp.text();
    if (!resp.ok) {
      let msg = text || `HTTP ${resp.status}`;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.detail) {
          msg = typeof parsed.detail === "string" ? parsed.detail : parsed.detail.message || JSON.stringify(parsed.detail);
        }
      } catch {
        // 保留原始文本
      }
      throw new Error(`服务端拒绝请求（HTTP ${resp.status}）：${msg}`);
    }
    return JSON.parse(text);
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`连接授权服务器超时（${url}）`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function httpDownloadZip(url, timeoutMs = 120000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "GET",
      headers: { "User-Agent": "wohu-ops-npm/1.1" },
      signal: controller.signal,
    });
    if (!resp.ok) {
      const errText = await resp.text();
      throw new Error(`下载安装包失败（HTTP ${resp.status}）：${errText}`);
    }
    const expectedSha = (resp.headers.get("x-package-sha256") || "").trim().toLowerCase();
    const arrayBuf = await resp.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    const actualSha = crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (expectedSha && actualSha !== expectedSha) {
      throw new Error("安装包 SHA-256 校验失败，文件可能被篡改或下载不完整。");
    }
    return { buffer: buf, sha256: actualSha };
  } finally {
    clearTimeout(timer);
  }
}

function defaultSpawnRunner(cmd, args, timeoutMs = 30000) {
  const proc = spawnSync(cmd, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: timeoutMs,
  });
  return {
    status: proc.error ? -1 : (proc.status ?? -1),
    stdout: String(proc.stdout || ""),
    stderr: String(proc.stderr || (proc.error ? proc.error.message : "") || ""),
  };
}

function buildPythonCandidates(platformName = process.platform, envMap = process.env, homeDir = os.homedir()) {
  if (platformName === "win32") {
    const localApp = envMap.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    const progFiles = envMap.ProgramFiles || "C:\\Program Files";
    const vers = ["313", "312", "311", "310"];
    const candidates = [
      { cmd: "python", prefixArgs: [] },
      { cmd: "py", prefixArgs: ["-3"] },
    ];
    for (const v of vers) {
      candidates.push({ cmd: path.join(localApp, "Programs", "Python", `Python${v}`, "python.exe"), prefixArgs: [] });
      candidates.push({ cmd: path.join(progFiles, `Python${v}`, "python.exe"), prefixArgs: [] });
      candidates.push({ cmd: `C:\\Python${v}\\python.exe`, prefixArgs: [] });
    }
    return candidates;
  }

  return [
    { cmd: "python3", prefixArgs: [] },
    { cmd: "/opt/homebrew/bin/python3", prefixArgs: [] },
    { cmd: "/usr/local/bin/python3", prefixArgs: [] },
    { cmd: "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3", prefixArgs: [] },
    { cmd: "python", prefixArgs: [] },
  ];
}

function findUsablePython(runner, platformName = process.platform, envMap = process.env) {
  const probeCode =
    "import sys; v=sys.version_info; print(f'WOHU_PY_OK:{v.major}.{v.minor}.{v.micro}:{int(v>=(3,10))}')";
  for (const cand of buildPythonCandidates(platformName, envMap)) {
    // 绝对路径候选若文件不存在则直接跳过（允许测试自定义 runner 时拦截）
    if (
      runner === defaultSpawnRunner &&
      path.isAbsolute(cand.cmd) &&
      !fs.existsSync(cand.cmd)
    ) {
      continue;
    }
    const res = runner(cand.cmd, [...cand.prefixArgs, "-c", probeCode], 8000);
    if (res.status !== 0) continue;
    const match = res.stdout.match(/WOHU_PY_OK:(\d+\.\d+\.\d+):([01])/);
    if (match && match[2] === "1") {
      return { cmd: cand.cmd, prefixArgs: cand.prefixArgs, version: match[1] };
    }
  }
  return null;
}

function refreshWindowsPathFromRegistry(runner) {
  if (process.platform !== "win32") return;
  const regQuery = (rootKey) => {
    const res = runner("reg", ["query", rootKey, "/v", "Path"], 5000);
    if (res.status !== 0) return "";
    const m = res.stdout.match(/Path\s+REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i);
    return m ? m[1].trim() : "";
  };
  const machinePath = regQuery("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment");
  const userPath = regQuery("HKCU\\Environment");
  const combined = [machinePath, userPath, process.env.PATH || ""].filter(Boolean).join(";");
  if (combined) {
    process.env.PATH = combined;
  }
}

function probeMissingPythonPackages(pyInfo, runner) {
  const mappingJson = JSON.stringify(
    Object.fromEntries(REQUIRED_PYTHON_PACKAGES.map((item) => [item.pkg, item.mod]))
  );
  const code = [
    "import importlib.util, json",
    `mods = json.loads(${JSON.stringify(mappingJson)})`,
    "missing = [k for k, m in mods.items() if importlib.util.find_spec(m) is None]",
    "print('WOHU_DEPS:' + json.dumps(missing))",
  ].join("; ");
  const res = runner(pyInfo.cmd, [...pyInfo.prefixArgs, "-c", code], 12000);
  if (res.status !== 0) return REQUIRED_PYTHON_PACKAGES.map((x) => x.pkg);
  const match = res.stdout.match(/WOHU_DEPS:(\[[^\r\n]*\])/);
  if (!match) return REQUIRED_PYTHON_PACKAGES.map((x) => x.pkg);
  try {
    const parsed = JSON.parse(match[1]);
    return Array.isArray(parsed) ? parsed : REQUIRED_PYTHON_PACKAGES.map((x) => x.pkg);
  } catch {
    return REQUIRED_PYTHON_PACKAGES.map((x) => x.pkg);
  }
}

/**
 * 自动检测并补齐 Python ≥3.10 与常用技能依赖包（openpyxl / pandas / pillow / jsonschema / pyyaml）。
 * - 优先清华镜像源，遇 PEP 668 自动加 --break-system-packages 或 --user，镜像不可达自动回退官方源；
 * - 任何环境补齐异常仅降级提示，绝不阻断插件主体安装。
 *
 * @param {{
 *   runner?: (cmd: string, args: string[], timeoutMs?: number) => { status: number, stdout: string, stderr: string },
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   log?: (msg: string) => void
 * }} [opts]
 */
export function ensureRuntimeDependencies(opts = {}) {
  const runner = opts.runner || defaultSpawnRunner;
  const platformName = opts.platform || process.platform;
  const envMap = opts.env || process.env;
  const log = opts.log || (() => {});
  const nodeVersion = process.versions.node;
  const allPkgNames = REQUIRED_PYTHON_PACKAGES.map((x) => x.pkg);

  try {
    let pyInfo = findUsablePython(runner, platformName, envMap);
    let pythonAutoInstalled = false;

    if (!pyInfo) {
      log("未检测到 Python ≥3.10，正在尝试自动安装 Python 3.12...");
      if (platformName === "win32") {
        const wg = runner(
          "winget",
          [
            "install",
            "-e",
            "--id",
            "Python.Python.3.12",
            "--accept-source-agreements",
            "--accept-package-agreements",
            "--silent",
          ],
          300000
        );
        if (wg.status === 0) {
          pythonAutoInstalled = true;
        }
        refreshWindowsPathFromRegistry(runner);
        pyInfo = findUsablePython(runner, platformName, envMap);
      } else if (platformName === "darwin") {
        for (const brewBin of ["brew", "/opt/homebrew/bin/brew", "/usr/local/bin/brew"]) {
          const chk = runner(brewBin, ["--version"], 5000);
          if (chk.status === 0) {
            const br = runner(brewBin, ["install", "python@3.12"], 300000);
            if (br.status === 0) pythonAutoInstalled = true;
            break;
          }
        }
        pyInfo = findUsablePython(runner, platformName, envMap);
      }
    }

    if (!pyInfo) {
      log("提示：未能自动安装 Python ≥3.10（插件本体已安装成功，如需运行表格/图片脚本可稍后前往 https://www.python.org/downloads/ 安装 Python 3.12）。");
      return {
        node_version: nodeVersion,
        python_found: false,
        python_version: "",
        python_auto_installed: false,
        packages_ready: [],
        packages_missing: allPkgNames,
        status: "python_missing",
      };
    }

    let missing = probeMissingPythonPackages(pyInfo, runner);
    if (missing.length === 0) {
      log(`运行环境检测通过：Node.js v${nodeVersion} | Python ${pyInfo.version} | 5 项技能依赖已齐全。`);
      return {
        node_version: nodeVersion,
        python_found: true,
        python_version: pyInfo.version,
        python_auto_installed: pythonAutoInstalled,
        packages_ready: allPkgNames,
        packages_missing: [],
        status: "ok",
      };
    }

    log(`正在为 Python ${pyInfo.version} 补齐技能依赖包（${missing.join(", ")}）...`);
    const pipCheck = runner(pyInfo.cmd, [...pyInfo.prefixArgs, "-m", "pip", "--version"], 10000);
    if (pipCheck.status !== 0) {
      runner(pyInfo.cmd, [...pyInfo.prefixArgs, "-m", "ensurepip", "--upgrade"], 60000);
    }

    const runPip = (extraFlags, useMirror) => {
      const pipArgs = [
        ...pyInfo.prefixArgs,
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
        "--prefer-binary",
        "-q",
        ...extraFlags,
        ...(useMirror ? ["-i", TSINGHUA_PYPI_URL] : []),
        ...missing,
      ];
      return runner(pyInfo.cmd, pipArgs, 180000);
    };

    let pipRes = runPip([], true);
    if (pipRes.status !== 0) {
      const errLow = `${pipRes.stderr}\n${pipRes.stdout}`.toLowerCase();
      if (errLow.includes("externally-managed-environment") || errLow.includes("break-system-packages")) {
        pipRes = runPip(["--break-system-packages"], true);
        if (pipRes.status !== 0) {
          pipRes = runPip(["--user"], true);
        }
      } else if (errLow.includes("access is denied") || errLow.includes("permission denied")) {
        pipRes = runPip(["--user"], true);
      }
    }

    // 清华源网络受限时自动回退官方默认源
    if (pipRes.status !== 0) {
      pipRes = runPip([], false);
      if (pipRes.status !== 0) {
        const errLow = `${pipRes.stderr}\n${pipRes.stdout}`.toLowerCase();
        if (errLow.includes("externally-managed-environment") || errLow.includes("break-system-packages")) {
          pipRes = runPip(["--break-system-packages"], false);
        } else {
          pipRes = runPip(["--user"], false);
        }
      }
    }

    const stillMissing = probeMissingPythonPackages(pyInfo, runner);
    const ready = allPkgNames.filter((p) => !stillMissing.includes(p));
    if (stillMissing.length === 0) {
      log(`Python 技能依赖已全部配齐（${ready.join(", ")}）。`);
    } else {
      log(`提示：部分 Python 依赖暂未装齐（未就绪：${stillMissing.join(", ")}），不影响插件安装与基础使用。`);
    }

    return {
      node_version: nodeVersion,
      python_found: true,
      python_version: pyInfo.version,
      python_auto_installed: pythonAutoInstalled,
      packages_ready: ready,
      packages_missing: stillMissing,
      status: stillMissing.length === 0 ? "ok" : "partial",
    };
  } catch (err) {
    log(`提示：环境依赖自动检测跳过（${err?.message || err}），插件本体已正常安装。`);
    return {
      node_version: nodeVersion,
      python_found: false,
      python_version: "",
      python_auto_installed: false,
      packages_ready: [],
      packages_missing: allPkgNames,
      status: "skipped",
    };
  }
}

/**
 * 执行完整的「识别当前 Agent → 卡密鉴权 → 下载水印包 → 按端裁剪安装 → 自动配齐 Python 技能依赖 → 分端记录状态」闭环。
 */
export async function runInstall(options) {
  const dirs = {
    wbHome: options.wbHome || path.join(os.homedir(), ".workbuddy"),
    dwUserData: options.dwUserData || defaultDoubaoworkUserData(),
    agyPlugins: options.agyPlugins || path.join(os.homedir(), ".gemini", "config", "plugins"),
    codexHome: options.codexHome || path.join(os.homedir(), ".codex"),
    claudeHome: options.claudeHome || path.join(os.homedir(), ".claude"),
    dshHome: options.dshHome || defaultDshHome(options.env || process.env),
  };
  const stateFile = options.stateFile || DEFAULT_STATE_FILE;
  const log = options.silent ? () => {} : (msg) => console.log(msg);

  const resolved = await resolveTargets(options.targets || ["current"], dirs, {
    env: options.env,
    cwd: options.cwd,
    ancestorNames: options.ancestorNames,
    interactive: Boolean(options.interactive),
  });
  const targetLabels = resolved.targets.map((t) => TARGET_DISPLAY_NAMES[t] || t).join("、");
  log(`目标客户端已锁定：${targetLabels}（识别来源：${resolved.reason}），仅安装该端原生支持的插件格式。`);

  const envServer = String((options.env || process.env).WOHU_SERVER_URL || (options.env || process.env).WOHU_LICENSE_SERVER || "").trim();
  const baseUrl = (options.serverUrl || envServer || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  const prevState = loadJson(stateFile, {});
  const anchorFile = path.join(path.dirname(stateFile), "device-anchor.json");
  const { deviceId, deviceLabel, legacyDeviceIds, fingerprintVersion, hardwareVerified } = getMachineFingerprint(
    prevState.device_id || "",
    { anchorFile, persistAnchor: true }
  );
  const prevByTarget =
    prevState.installed_by_target && typeof prevState.installed_by_target === "object"
      ? prevState.installed_by_target
      : {};
  const primaryTarget = resolved.targets[0];
  const currentVersion = String(prevByTarget[primaryTarget]?.version || prevState.version || "");

  log("正在校验卡密并绑定本机设备...");
  const act = await httpPostJson(`${baseUrl}/api/v1/activate`, {
    license_code: String(options.licenseCode || "").trim(),
    device_id: deviceId,
    device_label: deviceLabel,
    current_version: currentVersion,
    legacy_device_ids: legacyDeviceIds,
    fingerprint_version: fingerprintVersion,
    hardware_verified: hardwareVerified,
  });
  log(
    `校验通过！卡密类型=${act.license_type} | 渠道=${act.channel} | 最新版本=v${act.version} | 已绑设备=${act.bound_devices}/${act.max_devices} | 到期=${act.license_expires_at}`
  );
  if (act.upgrade_hint) {
    log(`【升级提示】${act.upgrade_hint}`);
  }

  log("正在下载专属安装包...");
  const { buffer: zipBuffer, sha256 } = await httpDownloadZip(`${baseUrl}${act.download_url}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wohu-ops-"));
  const results = [];
  const activeDwProfile =
    options.doubaoworkProfile === "all"
      ? "all"
      : options.doubaoworkProfile || detectActiveDoubaoworkProfile(options.cwd, dirs.dwUserData);
  try {
    const extractDir = path.join(tmpDir, "extracted");
    extractZipBuffer(zipBuffer, extractDir);

    for (const target of resolved.targets) {
      if (target === "workbuddy") {
        results.push(installToWorkbuddy(extractDir, act.version, dirs.wbHome, tmpDir));
      } else if (target === "doubaowork") {
        results.push(installToDoubaowork(extractDir, act.version, dirs.dwUserData, activeDwProfile));
      } else if (target === "antigravity") {
        results.push(installToAntigravity(extractDir, act.version, dirs.agyPlugins, tmpDir));
      } else if (target === "codex") {
        const cleanupLegacyCodexSkills = prevByTarget.codex?.format === "codex-skills";
        results.push(installToCodex(extractDir, act.version, dirs.codexHome, tmpDir, cleanupLegacyCodexSkills));
      } else if (target === "claude") {
        results.push(installToClaude(extractDir, act.version, dirs.claudeHome, tmpDir));
      } else if (target === "dsh") {
        results.push(installToDsh(extractDir, act.version, dirs.dshHome));
      }
    }
  } finally {
    removePathSafely(tmpDir);
  }

  const nowIso = utcNowIso();
  const mergedByTarget = { ...prevByTarget };
  for (const res of results) {
    if (res.status === "ok") {
      mergedByTarget[res.target] = {
        version: act.version,
        channel: act.channel,
        format: res.format || "",
        updated_at: nowIso,
      };
    }
  }
  const mergedTargets = Array.from(new Set([...Object.keys(mergedByTarget), ...resolved.targets])).sort();

  const canonicalServer =
    typeof act.canonical_server_url === "string" && /^https?:\/\//i.test(act.canonical_server_url.trim())
      ? act.canonical_server_url.trim().replace(/\/+$/, "")
      : baseUrl;

  writeJsonAtomic(stateFile, {
    server_url: canonicalServer,
    license_code: act.license_code,
    license_type: act.license_type,
    channel: act.channel,
    version: act.version,
    expires_at: act.license_expires_at,
    device_id: deviceId,
    sha256,
    installed_targets: mergedTargets,
    installed_by_target: mergedByTarget,
    last_installed_targets: resolved.targets,
    updated_at: nowIso,
  });

  let environment = null;
  const shouldEnsureDeps =
    options.ensureDeps !== undefined
      ? Boolean(options.ensureDeps)
      : !options.skipDeps && !options.silent && process.env.WOHU_SKIP_DEPS !== "1";
  if (shouldEnsureDeps) {
    environment = ensureRuntimeDependencies({
      runner: options.depRunner,
      platform: options.depPlatform,
      env: options.env,
      log,
    });
  }

  return {
    activation: act,
    detected_agent: resolved.detectedAgent,
    detection_reason: resolved.reason,
    resolved_targets: resolved.targets,
    installed: results,
    environment,
  };
}

/**
 * 仅检查当前 Agent 是否有新版本更新。
 */
export async function checkUpdate(options) {
  const stateFile = options.stateFile || DEFAULT_STATE_FILE;
  const prevState = loadJson(stateFile, {});
  const envServer = String((options.env || process.env).WOHU_SERVER_URL || (options.env || process.env).WOHU_LICENSE_SERVER || "").trim();
  const baseUrl = (options.serverUrl || envServer || prevState.server_url || DEFAULT_SERVER_URL).replace(/\/+$/, "");
  const key = String(options.licenseCode || prevState.license_code || "").trim();
  if (!key) {
    throw new Error("未提供卡密，请传入 --key <卡密>。");
  }
  const { agent } = detectCurrentAgent({ env: options.env, cwd: options.cwd, ancestorNames: options.ancestorNames });
  const byTarget = prevState.installed_by_target || {};
  const curVer = String((agent && byTarget[agent]?.version) || prevState.version || "");
  const { deviceId } = getMachineFingerprint(prevState.device_id || "", {
    anchorFile: path.join(path.dirname(stateFile), "device-anchor.json"),
    persistAnchor: false,
  });
  const res = await httpPostJson(`${baseUrl}/api/v1/check-update`, {
    license_code: key,
    device_id: deviceId,
    current_version: curVer,
  });
  return { ...res, detected_agent: agent };
}
