> **维护状态：过渡期**
>
> `nos-tool` 目前仍保留，但后续可能整体取消或拆分。
> 新项目不要把它当作稳定的核心 API；现有工具会逐步迁移到独立应用或 `nlib`。
> 路径和入口在迁移时可能调整，届时以新的文档为准。

# nos-tool

内置页面级工具集：file-explore、system-info、locale-text-tool、rtc-tool、peer-sandbox、peer-store-sandbox、peer-game、peer-large、sns、sns-multi。任何基于 NoneOS Core 的系统都可通过 `/nos-tool/` 直接使用（SW 代理到官方源）。

安装/升级引导（`_install/`）、nos-version 组件与公共组件已迁至 `nlib/`（见 [nlib/README.md](../nlib/README.md)）；旧路径由 SW 归一化与托管层 301 兼容。
