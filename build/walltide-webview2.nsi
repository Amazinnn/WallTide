Unicode True
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
!ifdef LEGACY_UPGRADE
  !define PRODUCT "Wallpaper App"
  !define APP_ID "com.wallpaperapp.app"
  !define LEGACY_GUID "41e72e7d-80ea-5fa1-8996-ddf0540491c9"
  !define INSTALL_KEY "Software\${LEGACY_GUID}"
  !define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\${LEGACY_GUID}"
  !define APP_EXE "Wallpaper App.exe"
  !define UNINSTALL_EXE "Uninstall Wallpaper App.exe"
!else
  !define PRODUCT "WallTide WebView2 Preview"
  !define APP_ID "WallTideWebView2Preview"
  !define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\WallTideWebView2Preview"
  !define INSTALL_KEY "${UNINSTALL}"
  !define APP_EXE "WallTideWebView2Probe.exe"
  !define UNINSTALL_EXE "Uninstall.exe"
!endif
!define LOGIN "Software\Microsoft\Windows\CurrentVersion\Run"
!define APPROVED "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
Name "${PRODUCT}"
OutFile "${OUTPUT}"
!ifdef LEGACY_UPGRADE
  InstallDir "$LOCALAPPDATA\Programs\Wallpaper App"
!else
  InstallDir "$LOCALAPPDATA\Programs\WallTideWebView2Preview"
!endif
InstallDirRegKey HKCU "${INSTALL_KEY}" "InstallLocation"
RequestExecutionLevel user
!ifdef OFFLINE
  SetCompressor lzma
!else
  SetCompressor /SOLID lzma
!endif
CRCCheck force
Page directory
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles
LoadLanguageFile "${NSISDIR}\Contrib\Language files\SimpChinese.nlf"

!macro RequireClosed
  System::Call 'kernel32::CreateMutexW(p 0, i 1, w "Local\${APP_ID}.Instance") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    MessageBox MB_OK|MB_ICONEXCLAMATION "请在系统托盘中退出 ${PRODUCT} 后重试。" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  ; Keep ownership until this installer or uninstaller exits.
!macroend

Section
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONEXCLAMATION "此安装包需要 64 位 Windows。" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  !insertmacro RequireClosed
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File "${INSTALLATION}"
  StrCpy $R1 '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\webview2-installation.ps1"'
  !ifdef LEGACY_INVENTORY
    File /oname=walltide-electron-0.1.0.json "${LEGACY_INVENTORY}"
    StrCpy $R1 '$R1 -LegacyInventory "$PLUGINSDIR\walltide-electron-0.1.0.json"'
  !endif
  ReadRegStr $0 HKCU "${INSTALL_KEY}" "InstallLocation"
  !ifdef LEGACY_UPGRADE
    ${If} $0 == ""
    ${OrIf} $0 != $INSTDIR
      MessageBox MB_OK|MB_ICONEXCLAMATION "覆盖升级候选包需要已登记的当前用户 Wallpaper App 安装目录。" /SD IDOK
      SetErrorLevel 1
      Abort
    ${EndIf}
  !endif
  ${If} $0 == $INSTDIR
    nsExec::ExecToLog '$R1 -Install "$INSTDIR" -Recover'
    Pop $0
    ${If} $0 != "0"
      Goto install_failed
    ${EndIf}
  ${EndIf}
  !ifdef LEGACY_UPGRADE
    IfFileExists "$INSTDIR\${APP_EXE}" 0 installer_directory_in_use
  !else
    IfFileExists "$INSTDIR\*.*" 0 installer_directory_ok
  !endif
  IfFileExists "$INSTDIR\${UNINSTALL_EXE}" 0 installer_directory_in_use
  ReadRegStr $0 HKCU "${INSTALL_KEY}" "InstallLocation"
  StrCmp $0 $INSTDIR installer_directory_ok
  installer_directory_in_use:
    MessageBox MB_OK|MB_ICONEXCLAMATION "此目录已有其他文件。请选择一个空目录。" /SD IDOK
    SetErrorLevel 1
    Abort
  installer_directory_ok:
  File "${PREREQUISITES}"
  StrCpy $R0 '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\webview2-prerequisites.ps1"'
  nsExec::ExecToLog '$R0 -Check'
  Pop $0
  ${If} $0 != "0"
    DetailPrint "正在安装 WallTide 所需的运行时。"
    !ifdef OFFLINE
      SetCompress off
      File /oname=desktop-runtime.exe "${DESKTOP_INSTALLER}"
      File /oname=webview2-runtime.exe "${WEBVIEW_INSTALLER}"
      SetCompress auto
      nsExec::ExecToLog '$R0 -Offline'
    !else
      nsExec::ExecToLog '$R0'
    !endif
    Pop $0
    ${If} $0 == "3010"
      MessageBox MB_OK|MB_ICONINFORMATION "请重新启动 Windows，再运行此安装包。" /SD IDOK
      SetErrorLevel 3010
      Abort
    ${ElseIf} $0 != "0"
      MessageBox MB_OK|MB_ICONSTOP "所需运行时安装失败。请检查安装详情，联网安装失败时可使用完整离线包。" /SD IDOK
      SetErrorLevel 1
      Abort
    ${EndIf}
  ${EndIf}
  !ifdef NODE_VERSION
    DetailPrint "正在准备 WallTide 自带的 Node.js 运行时。"
    nsExec::ExecToLog '$R0 -StageNode "$PLUGINSDIR" -PreviousNode "$INSTDIR\node.exe" -NodeVersion "${NODE_VERSION}" -NodeHash "${NODE_HASH}" -Node7zHash "${NODE_7Z_HASH}" -NodeZipHash "${NODE_ZIP_HASH}"'
    Pop $0
    ${If} $0 != "0"
      MessageBox MB_OK|MB_ICONSTOP "Node.js 运行时准备失败。请检查网络后重试，或使用完整离线包。" /SD IDOK
      SetErrorLevel 1
      Abort
    ${EndIf}
  !endif
  ${GetParent} "$INSTDIR" $R3
  CreateDirectory "$R3"
  ClearErrors
  GetTempFileName $R2 "$R3"
  IfErrors install_failed
  Delete "$R2"
  IfErrors install_failed
  SetOutPath "$R2"
  IfErrors install_failed
  !ifdef NODE_VERSION
    File /r /x *.pdb /x *.xml /x node.exe "${PAYLOAD}\*"
    IfErrors install_failed
    CopyFiles /SILENT "$PLUGINSDIR\node.exe" "$R2"
    IfErrors install_failed
  !else
    File /r /x *.pdb /x *.xml "${PAYLOAD}\*"
    IfErrors install_failed
  !endif
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/VERIFY" $1
  StrCpy $R4 "0"
  IfErrors +2
    StrCpy $R4 "1"
  ${If} $R4 == "0"
    ClearErrors
    WriteUninstaller "$R2\${UNINSTALL_EXE}"
    IfErrors install_failed
  ${EndIf}
  ; Release the staging directory as the process working directory before it is renamed.
  SetOutPath "$PLUGINSDIR"
  nsExec::ExecToLog '$R1 -Install "$INSTDIR" -Stage "$R2" -AppExecutable "${APP_EXE}"'
  Pop $0
  ${If} $0 != "0"
    Goto install_failed
  ${EndIf}
  ${If} $R4 == "1"
    Goto installed
  ${EndIf}
  SetOutPath "$INSTDIR"
  !ifndef LEGACY_UPGRADE
    CreateShortcut "$SMPROGRAMS\${PRODUCT}.lnk" "$INSTDIR\${APP_EXE}"
    WriteRegStr HKCU "${UNINSTALL}" "DisplayName" "${PRODUCT}"
    WriteRegStr HKCU "${UNINSTALL}" "DisplayVersion" "0.1.0-webview2-preview"
  !endif
  WriteRegStr HKCU "${UNINSTALL}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL}" "UninstallString" '"$INSTDIR\${UNINSTALL_EXE}"'
  WriteRegStr HKCU "${UNINSTALL}" "QuietUninstallString" '"$INSTDIR\${UNINSTALL_EXE}" /S'
  Goto installed
  install_failed:
    MessageBox MB_OK|MB_ICONSTOP "未能切换到新版本。安装详情中有错误和恢复位置。" /SD IDOK
    SetErrorLevel 1
    Abort
  installed:
SectionEnd

Section "Uninstall"
  !insertmacro RequireClosed
  ReadRegStr $0 HKCU "${INSTALL_KEY}" "InstallLocation"
  ${If} $0 != $INSTDIR
    MessageBox MB_OK|MB_ICONEXCLAMATION "请从 Windows 设置中卸载当前登记的 ${PRODUCT}。" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  DeleteRegValue HKCU "${LOGIN}" "${APP_ID}"
  DeleteRegValue HKCU "${APPROVED}" "${APP_ID}"
  !ifdef LEGACY_UPGRADE
    ReadRegStr $0 HKCU "${INSTALL_KEY}" "ShortcutName"
    ${If} $0 != ""
      ${GetFileName} "$0" $2
      ${If} $0 == $2
        ReadRegStr $1 HKCU "${INSTALL_KEY}" "MenuDirectory"
        ${GetFileName} "$1" $2
        ${If} $1 == ""
          Delete "$SMPROGRAMS\$0.lnk"
        ${ElseIf} $1 == $2
        ${AndIf} $1 != ".."
          Delete "$SMPROGRAMS\$1\$0.lnk"
        ${EndIf}
        Delete "$DESKTOP\$0.lnk"
      ${EndIf}
    ${EndIf}
    DeleteRegKey HKCU "${INSTALL_KEY}"
  !else
    Delete "$SMPROGRAMS\${PRODUCT}.lnk"
  !endif
  DeleteRegKey HKCU "${UNINSTALL}"
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\web"
  RMDir /r "$INSTDIR\wallpaper-motion"
  RMDir /r "$INSTDIR\runtimes"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\WallTideWebView2Probe.*"
  Delete "$INSTDIR\node.exe"
  Delete "$INSTDIR\backend.cjs"
  Delete "$INSTDIR\session-proxy.cjs"
  Delete "$INSTDIR\backend-bridge.js"
  Delete "$INSTDIR\bridge.js"
  Delete "$INSTDIR\LICENSE-Node.txt"
  Delete "$INSTDIR\LICENSE-WallTide.txt"
  Delete "$INSTDIR\${UNINSTALL_EXE}"
  RMDir "$INSTDIR"
SectionEnd
