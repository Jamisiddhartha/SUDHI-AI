Unicode true
Name "Sudhi AI"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\Sudhi AI"
RequestExecutionLevel user
SetCompressor /FINAL zlib
ShowInstDetails nevershow
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Section "Sudhi AI"
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r "${PAYLOAD}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\Sudhi AI.lnk" "$INSTDIR\Sudhi AI.exe"
  CreateShortcut "$DESKTOP\Sudhi AI.lnk" "$INSTDIR\Sudhi AI.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SudhiAI" "DisplayName" "Sudhi AI"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SudhiAI" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SudhiAI" "DisplayIcon" "$INSTDIR\Sudhi AI.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SudhiAI" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  !include "${REMOVAL}"
  Delete "$SMPROGRAMS\Sudhi AI.lnk"
  Delete "$DESKTOP\Sudhi AI.lnk"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\SudhiAI"
SectionEnd
