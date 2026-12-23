Unicode True
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
!define PRODUCT "WallTide WebView2 Preview"
!define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\WallTideWebView2Preview"
!define LOGIN "Software\Microsoft\Windows\CurrentVersion\Run"
!define APPROVED "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
Name "${PRODUCT}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\WallTideWebView2Preview"
InstallDirRegKey HKCU "${UNINSTALL}" "InstallLocation"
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
  System::Call 'kernel32::CreateMutexW(p 0, i 1, w "Local\WallTideWebView2Preview.Instance") p.r0 ?e'
  Pop $1
  ${If} $0 == 0
  ${OrIf} $1 == 183
    MessageBox MB_OK|MB_ICONEXCLAMATION "请在系统托盘中退出 WallTide WebView2 预览版后重试。" /SD IDOK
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
  ReadRegStr $0 HKCU "${UNINSTALL}" "InstallLocation"
  ${If} $0 == $INSTDIR
    nsExec::ExecToLog '$R1 -Install "$INSTDIR" -Recover'
    Pop $0
    ${If} $0 != "0"
      Goto install_failed
    ${EndIf}
  ${EndIf}
  IfFileExists "$INSTDIR\*.*" 0 installer_directory_ok
  IfFileExists "$INSTDIR\Uninstall.exe" 0 installer_directory_in_use
  ReadRegStr $0 HKCU "${UNINSTALL}" "InstallLocation"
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
  ${GetParent} "$INSTDIR" $R3
  CreateDirectory "$R3"
  ClearErrors
  GetTempFileName $R2 "$R3"
  IfErrors install_failed
  Delete "$R2"
  IfErrors install_failed
  SetOutPath "$R2"
  IfErrors install_failed
  File /r /x *.pdb /x *.xml "${PAYLOAD}\*"
  IfErrors install_failed
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/VERIFY" $1
  StrCpy $R4 "0"
  IfErrors +2
    StrCpy $R4 "1"
  ${If} $R4 == "0"
    ClearErrors
    WriteUninstaller "$R2\Uninstall.exe"
    IfErrors install_failed
  ${EndIf}
  ; Release the staging directory as the process working directory before it is renamed.
  SetOutPath "$PLUGINSDIR"
  nsExec::ExecToLog '$R1 -Install "$INSTDIR" -Stage "$R2"'
  Pop $0
  ${If} $0 != "0"
    Goto install_failed
  ${EndIf}
  ${If} $R4 == "1"
    Goto installed
  ${EndIf}
  SetOutPath "$INSTDIR"
  CreateShortcut "$SMPROGRAMS\${PRODUCT}.lnk" "$INSTDIR\WallTideWebView2Probe.exe"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayVersion" "0.1.0-webview2-preview"
  WriteRegStr HKCU "${UNINSTALL}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  Goto installed
  install_failed:
    MessageBox MB_OK|MB_ICONSTOP "未能切换到新版本。安装详情中有错误和恢复位置。" /SD IDOK
    SetErrorLevel 1
    Abort
  installed:
SectionEnd

Section "Uninstall"
  !insertmacro RequireClosed
  ReadRegStr $0 HKCU "${UNINSTALL}" "InstallLocation"
  ${If} $0 != $INSTDIR
    MessageBox MB_OK|MB_ICONEXCLAMATION "请从 Windows 设置中卸载当前登记的 WallTide 预览版。" /SD IDOK
    SetErrorLevel 1
    Abort
  ${EndIf}
  DeleteRegValue HKCU "${LOGIN}" "WallTideWebView2Preview"
  DeleteRegValue HKCU "${APPROVED}" "WallTideWebView2Preview"
  DeleteRegKey HKCU "${UNINSTALL}"
  Delete "$SMPROGRAMS\${PRODUCT}.lnk"
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\web"
  RMDir /r "$INSTDIR\wallpaper-motion"
  RMDir /r "$INSTDIR\runtimes"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\WallTideWebView2Probe.*"
  Delete "$INSTDIR\node.exe"
  Delete "$INSTDIR\backend.cjs"
  Delete "$INSTDIR\backend-bridge.js"
  Delete "$INSTDIR\bridge.js"
  Delete "$INSTDIR\LICENSE-Node.txt"
  Delete "$INSTDIR\LICENSE-WallTide.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
