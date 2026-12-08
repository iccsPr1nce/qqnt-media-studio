# Local QQNT media audit and cleanup

`run_local.ps1` uses Windows PowerShell 5.1, Python 3.9+ (via `.venv` created by `setup.ps1`), and the MSYS2 SQLCipher CLI.

## 0. One-click setup

```powershell
.\setup.ps1 -Mirror
```

This creates `.venv`, installs `requirements.txt` (`Pillow`, `pysilk-mod`), downloads `sqlcipher.exe` into `.\sqlcipher\bin\`, and optionally saves your `nt_qq` and `work` directories into a gitignored `local.config.json`.

## A. Local Web Console (Recommended)

Start the local web UI (binds strictly to `127.0.0.1`):

```powershell
.\run_local.ps1 -Action Web
```

Or pass paths explicitly:

```powershell
.\run_local.ps1 -Action Web -Ntqq 'D:\Tencent Files\<your_qq>\nt_qq' -Work 'D:\qq-work'
```

- Opens `http://127.0.0.1:8765` automatically (pass `-Port <num>` or `-NoBrowser` if needed).
- Works immediately in **by-month disk browse** mode before decrypting, and unlocks **per-group / per-friend ranking, unique reclaimable space, visual gallery, and Dry-Run -> Apply cleanup** after running Analyze (either via CLI or right inside the Web UI).

## B. CLI Export and Rank

Exit QQ from the tray and keep it closed through planning and cleanup.

```powershell
.\run_local.ps1 -Action Analyze
```

For a PowerShell variable already holding the passphrase, pass `-Key $qqDbKey`. The interactive prompt avoids saving the passphrase in PowerShell command history, and passes it to Python/SQLCipher via standard input.

The runner reads `nt_msg.db`, `group_info.db`, and `profile_info.db` from `<Ntqq>\nt_db`, strips the 1,024-byte header on working copies, exports plaintext SQLite into `<Work>\snapshot-*`, and never modifies original QQ databases. Keep `<Work>` private.

To recalculate the ranking from the existing export:

```powershell
.\run_local.ps1 -Action Usage -Folders 'Pic,Video,Emoji,File'
```

## C. CLI Plan, Preview, and Apply

Replace the example IDs with entries from your rankings (`groups.json` / `friends.json`):

```powershell
.\run_local.ps1 -Action Plan -Group '123456789','987654321' -Friend 'u_example' -Folders 'Pic,Video,Emoji'
.\run_local.ps1 -Action Delete -DryRun
Import-Csv -LiteralPath '.\work\cleanup-plan.csv' | Select-Object path,bytes,md5
```

After reviewing the CSV, apply it explicitly:

```powershell
.\run_local.ps1 -Action Delete -Apply
```

Apply requires a successful preview for the same CSV and snapshot, validates file metadata before deleting, and writes every deleted path into `<Work>\deleted.csv`.
