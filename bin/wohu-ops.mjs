#!/usr/bin/env node
/**
 * 卧虎亚马逊运营套件官方 CLI（npx -y wohu-ops --key <卡密>）。
 */

import readline from "node:readline";
import {
  DEFAULT_SERVER_URL,
  DEFAULT_STATE_FILE,
  TARGET_DISPLAY_NAMES,
  checkUpdate,
  loadJson,
  runInstall,
} from "../lib/installer.mjs";

function printHelp() {
  console.log(`卧虎亚马逊运营套件官方安装器 (wohu-ops)

用法:
  npx -y wohu-ops --key <卡密或班级通码> [--target current|workbuddy|doubaowork|antigravity|codex|claude|dsh|all]
  npx -y wohu-ops --check-only [--key <卡密>]

常用参数:
  -k, --key <CODE>      班级通码或个人 Pro 升级卡密（留空复用已保存卡密或交互输入）
  -t, --target <NAME>   安装目标（默认 current：仅自动识别并安装当前所在 Agent 原生格式）
      --profile <NAME>  可选：指定豆包工作 Profile（默认自动识别当前活跃账号，填 all 更新全部）
      --server <URL>    可选：覆盖默认授权服务器地址
      --skip-deps       仅安装插件，跳过 Python 与技能依赖自动检测补齐
      --check-only      仅检查当前 Agent 是否有新版本，不修改本地文件
  -h, --help            显示帮助信息
`);
}

function parseArgs(argv) {
  const args = {
    key: "",
    target: "current",
    profile: "",
    server: "",
    skipDeps: false,
    checkOnly: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "-h" || tok === "--help") {
      args.help = true;
    } else if (tok === "--check-only") {
      args.checkOnly = true;
    } else if (tok === "--skip-deps") {
      args.skipDeps = true;
    } else if (tok === "-k" || tok === "--key") {
      args.key = argv[++i] || "";
    } else if (tok.startsWith("--key=")) {
      args.key = tok.slice("--key=".length);
    } else if (tok === "-t" || tok === "--target") {
      args.target = argv[++i] || "current";
    } else if (tok.startsWith("--target=")) {
      args.target = tok.slice("--target=".length);
    } else if (tok === "--profile") {
      args.profile = argv[++i] || "";
    } else if (tok.startsWith("--profile=")) {
      args.profile = tok.slice("--profile=".length);
    } else if (tok === "--server") {
      args.server = argv[++i] || "";
    } else if (tok.startsWith("--server=")) {
      args.server = tok.slice("--server=".length);
    } else if (!tok.startsWith("-") && !args.key) {
      // 允许简写位置参数：npx -y wohu-ops WOHU-NB
      args.key = tok;
    }
  }
  return args;
}

async function promptKey() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question("请输入班级通码或个人升级卡密: ", (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }

  const prev = loadJson(DEFAULT_STATE_FILE, {});
  const serverUrl = (
    args.server.trim() ||
    (process.env.WOHU_LICENSE_SERVER || "").trim() ||
    String(prev.server_url || "").trim() ||
    DEFAULT_SERVER_URL
  ).replace(/\/+$/, "");

  let key = args.key.trim() || String(prev.license_code || "").trim();
  if (!key && process.stdin.isTTY) {
    key = await promptKey();
  }
  if (!key) {
    console.error("错误：未提供卡密，请传入 --key <卡密或班级通码>。");
    return 2;
  }

  if (args.checkOnly) {
    const res = await checkUpdate({ serverUrl, licenseCode: key });
    console.log(JSON.stringify(res, null, 2));
    return 0;
  }

  const targets = args.target
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  const summary = await runInstall({
    serverUrl,
    licenseCode: key,
    targets,
    doubaoworkProfile: args.profile || undefined,
    interactive: true,
    skipDeps: args.skipDeps,
  });

  const names = summary.resolved_targets.map((t) => TARGET_DISPLAY_NAMES[t] || t).join("、");
  const envInfo = summary.environment;
  console.log("\n================ 卧虎套件安装与环境配齐汇总 ================");
  console.log(`• Node.js 环境 : v${process.versions.node} (已就绪)`);
  if (envInfo) {
    if (envInfo.python_found) {
      const depDesc =
        envInfo.packages_missing.length === 0
          ? `技能依赖 ${envInfo.packages_ready.join("/")} 已全部就绪`
          : `已就绪 ${envInfo.packages_ready.join("/") || "无"}；待补 ${envInfo.packages_missing.join("/")}`;
      console.log(`• Python 环境  : ${envInfo.python_version} (${depDesc})`);
    } else {
      console.log("• Python 环境  : 未检测到 Python ≥3.10（可稍后安装 Python 3.12 以支持表格/图片脚本）");
    }
  }
  console.log(
    `• 插件安装结果 : ${names} -> v${summary.activation.version} (已绑设备 ${summary.activation.bound_devices}/${summary.activation.max_devices} 台)`
  );
  console.log("• 下一步操作   : 请完全退出并重新打开当前 AI 客户端使新插件生效！");
  console.log("============================================================");
  console.log(JSON.stringify(summary.installed, null, 2));
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`安装未完成：${err?.message || err}`);
    process.exitCode = 1;
  });
