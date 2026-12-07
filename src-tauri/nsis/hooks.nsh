!macro StopMastDesktopWorker
  ; Terminate any running or orphaned worker tree so PyInstaller _internal DLLs
  ; (such as VCRUNTIME140.dll) are unlocked before copying or removing files.
  nsExec::Exec 'taskkill /F /T /IM mast-desktop-worker.exe'
  Pop $0
  ; Only pause briefly if taskkill actually terminated a live process ($0 == 0).
  StrCmp $0 "0" 0 +2
  Sleep 150
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro StopMastDesktopWorker
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro StopMastDesktopWorker
!macroend
