' Run the cookie refresh with no visible window (used by Task Scheduler)
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
sh.CurrentDirectory = fso.GetParentFolderName(WScript.ScriptFullName)
If Not fso.FolderExists(".cache") Then fso.CreateFolder(".cache")
sh.Run "cmd /c node scripts\refresh-cookie.mjs --headless > .cache\refresh.log 2>&1", 0, True
