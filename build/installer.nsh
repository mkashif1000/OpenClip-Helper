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
    CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0
  ${endif}
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  ${endif}
!macroend
