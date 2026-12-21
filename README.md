# WallTide

WallTide 是一个 Windows 壁纸应用。它提供多来源搜索、本地收藏、桌面壁纸轮播和随系统声音变化的桌面效果。

在应用设置的「启动与后台」中可以启用随 Windows 登录启动。安装后的默认行为是关闭自启、点击窗口关闭按钮时收到托盘。单击托盘图标可恢复窗口，托盘菜单里的「退出」会停止后台任务。

## 从源码运行

需要 Windows x64、Node.js 24、.NET 8 SDK，以及具备 C++ 工具的 Visual Studio Build Tools。

```powershell
npm ci
npm run rebuild
npm run dev
```

运行 `npm run dist` 生成 Windows x64 NSIS 安装包，输出到 `release/`。安装包包含 Electron 和动效组件所需的 .NET 桌面运行时。

## 许可

项目代码采用 [MIT 许可](LICENSE)。动效组件及音频可视化的第三方项目见 [第三方声明](native/WallpaperMotion/THIRD-PARTY-NOTICES.txt)。来源站点的图片由站点提供，对应权利归原权利人。
