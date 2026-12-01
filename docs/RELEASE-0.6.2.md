# Workstation Mini 0.6.2

- 关系图谱展示全库双链，也可从笔记查看 1–3 跳邻居，按分区和标签筛选。节点会标出有关联卡片的笔记及到期状态。
- 笔记阅读页提供反向链接的来源小节与原文摘录。可从笔记直接复习相关卡片，只读模式也支持评分。修复了快速翻页时目录高亮退回上一章节的问题。
- 关闭确认框后迅速切换输入框，焦点会留在新选的输入框。从 0.4.2 升级还包括 360 px 窄窗导航、待办改期撤销、未保存编辑保护和 Git 冲突选边前的备份。
- 日常开发用 `npm test` 运行核心回归，全程无应用窗口。需要桌面交互时，可用 `npm run test:desktop -- tests/文件名.test.js` 单独验证。

Windows x64 使用 `workstation-mini-0.6.2-setup.exe`，Apple Silicon macOS 使用 `workstation-mini-0.6.2-mac-arm64.dmg`。随附的 `SHA256SUMS.txt` 可用于核验下载文件。
