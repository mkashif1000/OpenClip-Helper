; Installer extras: a page with "Create a desktop shortcut" (ticked), and its removal on uninstall.
!include nsDialogs.nsh
!include LogicLib.nsh
!ifndef BUILD_UNINSTALLER
  Var DesktopShortcutBox
  Var MakeDesktopShortcut
!endif

!macro customPageAfterChangeDir
  Page custom ShortcutPageCreate ShortcutPageLeave

  Function ShortcutPageCreate
    ${if} ${isUpdated}
      StrCpy $MakeDesktopShortcut ${BST_UNCHECKED}
      Abort
    ${endif}
    StrCpy $MakeDesktopShortcut ${BST_CHECKED}
    !insertmacro MUI_HEADER_TEXT "Shortcut" "Where you can open OpenClip Helper from."
    nsDialogs::Create 1018
    Pop $0
    ${NSD_CreateLabel} 0 0 100% 40u "OpenClip Helper starts with Windows and keeps running in the background (its icon sits in the tray, near the clock). You can close its window any time. It is also in the Start menu."
    Pop $0
    ${NSD_CreateCheckbox} 0 48u 100% 12u "Create a &desktop shortcut"
    Pop $DesktopShortcutBox
    ${NSD_Check} $DesktopShortcutBox
    nsDialogs::Show
  FunctionEnd

  Function ShortcutPageLeave
    ${NSD_GetState} $DesktopShortcutBox $MakeDesktopShortcut
  FunctionEnd
!macroend

!macro customInstall
  ${if} $MakeDesktopShortcut == ${BST_CHECKED}
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$appExe" "" "$INSTDIR\resources\icon.ico" 0 "" "" "${APP_DESCRIPTION}"
    # Same app id as the window, so Windows shows one taskbar button with the app's icon.
    WinShell::SetLnkAUMI "$DESKTOP\${SHORTCUT_NAME}.lnk" "${APP_ID}"
  ${endif}
  # Start menu shortcut, made again on every install and update with its icon set to the app's .ico:
  # Windows takes the taskbar icon from this shortcut (it matches the window by app id), and an older
  # shortcut kept from a previous version showed a blank page.
  CreateShortCut "$newStartMenuLink" "$appExe" "" "$INSTDIR\resources\icon.ico" 0 "" "" "${APP_DESCRIPTION}"
  ClearErrors
  WinShell::SetLnkAUMI "$newStartMenuLink" "${APP_ID}"
  # Refresh icons (a reinstall over an older version can leave a blank icon cached).
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  ${endif}
!macroend
