; The app's sidecar is a program of its own and ends a moment after the app does. Its file cannot be
; replaced before that, so both installing over an older version and updating wait for it.
!macro WAIT_FOR_SIDECAR
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Push $0
  Push $1
  StrCpy $1 0
  ${DoWhile} ${FileExists} "$INSTDIR\line-sidecar.exe"
    ClearErrors
    FileOpen $0 "$INSTDIR\line-sidecar.exe" a
    ${IfNot} ${Errors}
      FileClose $0
      ${ExitDo}
    ${EndIf}
    IntOp $1 $1 + 1
    ${If} $1 > 60 ; 15 seconds: let the installer ask what to do
      ${ExitDo}
    ${EndIf}
    Sleep 250
  ${Loop}
  ClearErrors
  Pop $1
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro WAIT_FOR_SIDECAR
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro WAIT_FOR_SIDECAR
!macroend
