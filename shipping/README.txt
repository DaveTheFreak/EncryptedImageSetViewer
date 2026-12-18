JXL Encrypted Image Set Viewer
==============================

How to run:
  1. Double-click Start.bat
  2. Your default browser opens the app automatically.
  3. The command window closes by itself; the app keeps running.
  4. Close the browser tab when done - the background server shuts down
     automatically a few seconds later. (Reloading the tab does NOT shut it
     down.)

Requirements: Windows 10/11 with PowerShell (included by default). No Node,
no installation, no internet needed - everything runs locally on your PC.

Notes:
  - The app works fully offline. Nothing is uploaded anywhere.
  - Opened image sets are remembered (encrypted) per browser profile under
    http://localhost:4173 - reopening in the same browser restores them
    (password still required). Re-import the .jxlp files if you switch
    browsers or clear browser data.
  - To stop the server manually: close the browser tab, or run Start.bat
    again after closing the tab (it frees the port automatically).
  - The folder can be zipped as-is and shared; unzip anywhere and run Start.bat.
