; Keep Tauri's upgrade, shortcut and WebView2 handling in the stock wizard.
!define MUI_BGCOLOR "0E1A32"
!define MUI_TEXTCOLOR "EDF3FF"
!define MUI_HEADERIMAGE_RIGHT
!define MUI_INSTFILESPAGE_COLORS "99EADF 0E1A32"
!define MUI_WELCOMEPAGE_TITLE "Welcome to Alisa Studio"
!define MUI_WELCOMEPAGE_TEXT "Set up your AI coding workspace with Yurachi.$\r$\n$\r$\nSetup installs Alisa Studio for your Windows account. You can choose the install folder on the next screen.$\r$\n$\r$\nClose any running copy of Alisa Studio before continuing."
!define MUI_FINISHPAGE_TITLE "Your studio is ready"
!define MUI_FINISHPAGE_TEXT "Alisa Studio is installed. Open a project to start working with your agents."

; Declare the label handles before the callback. Tauri supplies its own bitmap later.
!define MUI_PAGE_UNINSTALLER_PREFIX ""
!insertmacro MUI_WELCOMEPAGE_INTERFACE
!undef MUI_PAGE_UNINSTALLER_PREFIX
!undef MUI_WELCOMEFINISHPAGE_BITMAP
!define MUI_PAGE_CUSTOMFUNCTION_SHOW StudioWelcome
Function StudioWelcome
  SetCtlColors $mui.WelcomePage.Title "FFA7D5" "${MUI_BGCOLOR}"
FunctionEnd
