# wohu-ops

卧虎亚马逊运营套件官方一键安装器（纯 Node.js 零依赖空壳工具，不含任何商业 Skill 明文内容）。

## 快速安装

在任意 AI 客户端或终端（Windows / macOS / Linux 通用）中执行：

```bash
npx -y https://github.com/WOHUPA/wohu-ops/archive/refs/tags/v1.3.2.tar.gz --key <你的班级通码或个人卡密>
```

## 核心特性

- **自动识别当前 Agent**：默认仅安装到当前正在使用的那一个 AI 客户端（WorkBuddy / 豆包工作 / Google Antigravity / OpenAI Codex / Claude Code / DeepSeek Harness），不会误装到其他客户端。
- **自动配齐运行依赖**：安装插件的同时自动检测 Python ≥3.10（缺失自动通过 winget/brew 补装 Python 3.12）并用清华镜像源补齐 `openpyxl / pandas / pillow / jsonschema / pyyaml` 常用技能依赖。
- **按端原生裁剪**：只写入目标客户端原生支持的插件清单、钩子与技能目录。
- **零第三方依赖**：纯 Node.js 18+ 内置能力，无需预装 Python 或解压工具。
- **指定端安装**：如需在独立终端指定客户端，传入 `--target workbuddy`（或 `doubaowork` / `antigravity` / `codex` / `claude` / `dsh`）。
