[Setup]
AppName=RelayDesk
AppVersion=1.0.0
DefaultDirName={autopf}\RelayDesk
DefaultGroupName=RelayDesk
OutputDir=release-installer
OutputBaseFilename=RelayDesk-Setup
Compression=lzma2
SolidCompression=yes
PrivilegesRequired=admin
UninstallDisplayIcon={app}\relaydesk.exe

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional icons:"; Flags: unchecked
Name: "startup"; Description: "Start RelayDesk when Windows signs in"; GroupDescription: "Startup:"

[Files]
Source: "release\relaydesk.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "release\dist\*"; DestDir: "{app}\dist"; Flags: ignoreversion recursesubdirs createallsubdirs

[Dirs]
; Allows saving .data\auth.json, relaydesk-agent.ps1, and capture.log without Admin
Name: "{app}\.data"; Permissions: users-modify

[Icons]
Name: "{group}\RelayDesk"; Filename: "{app}\relaydesk.exe"
Name: "{autodesktop}\RelayDesk"; Filename: "{app}\relaydesk.exe"; Tasks: desktopicon
Name: "{userstartup}\RelayDesk"; Filename: "{app}\relaydesk.exe"; Tasks: startup

[Run]
Filename: "netsh.exe"; Parameters: "advfirewall firewall add rule name=""RelayDesk (TCP 3000)"" dir=in action=allow protocol=TCP localport=3000 program=""{app}\relaydesk.exe"""; Flags: runhidden; StatusMsg: "Allowing RelayDesk through Windows Firewall..."
Filename: "{app}\relaydesk.exe"; Description: "Launch RelayDesk now"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "taskkill.exe"; Parameters: "/f /im relaydesk.exe"; Flags: runhidden; RunOnceId: "StopRelayDesk"
Filename: "netsh.exe"; Parameters: "advfirewall firewall delete rule name=""RelayDesk (TCP 3000)"""; Flags: runhidden; RunOnceId: "RemoveFirewallRule"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\.data"
Type: dirifempty; Name: "{app}"
