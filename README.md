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

## WebView2 迁移预览

预览版使用独立的安装位置与用户数据目录。在线包约 6 MiB，安装时会下载缺少的 WebView2、.NET Desktop Runtime 和应用所用的 Node.js。Node.js 的 7z 下载约 22 MiB，系统无法解包时会下载 ZIP。运行时放在应用目录，更新时可复用相同版本的文件。完整离线包约 365 MiB，内含全部运行时。两种方式安装后的应用文件一致。

从干净检出运行 `npm ci --ignore-scripts`，然后调用以下脚本。预览版使用所锁定的 SQLite 依赖自带的 Windows x64 二进制。使用官方 Windows x64 Node.js 24 和 .NET 8 SDK，并提供 NSIS 3 的 `makensis.exe` 及正在使用的 Node.js 版本附带的 `LICENSE`。构建时会从 Node.js 官网读取该版本的校验值。

```powershell
& .\build\build-webview2.ps1 -MakeNsis C:\tools\NSIS\makensis.exe -NodeLicense C:\tools\node\LICENSE
```

要同时生成离线包，传入 `-OfflineWebViewInstaller` 和 `-OfflineDesktopInstaller`，分别指向 [WebView2 Evergreen Standalone Installer x64](https://developer.microsoft.com/microsoft-edge/webview2/#download-section) 和 [.NET Desktop Runtime 8 x64](https://dotnet.microsoft.com/download/dotnet/8.0)。构建产物位于 `release/webview2/`。

更新预览版时，先从托盘退出应用，再运行任一安装包。安装器先在同一磁盘解包，完成后再替换应用目录。更新中断时，在原安装位置重新运行安装包可恢复未完成的目录切换。

成功更新后，安装目录旁会保留以 `.walltide-previous-` 加日期命名的旧程序目录。手动回退时，先退出应用，将当前安装目录改名备份，再将对应的旧程序目录改回原安装目录名。用户数据继续使用原来的预览版数据位置。

构建脚本的 `-LegacyUpgrade` 生成覆盖升级候选包，供隔离环境验收。它沿用当前用户版 Electron 的登记目录、`Wallpaper App.exe` 路径，以及 `%APPDATA%\wallpaper-app` 数据目录。候选包要求存在旧版安装登记。WebView2 在数据目录里使用独立的浏览器配置。

## 许可

项目代码采用 [MIT 许可](LICENSE)。动效组件及音频可视化的第三方项目见 [第三方声明](native/WallpaperMotion/THIRD-PARTY-NOTICES.txt)。来源站点的图片由站点提供，对应权利归原权利人。
