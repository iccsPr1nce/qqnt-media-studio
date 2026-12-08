"""Export QQNT snapshots, rank chat media and preview or apply per-chat plans."""

import argparse
import csv
import hashlib
import io
import json
import os
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
from collections import defaultdict
from contextlib import closing
from pathlib import Path

from qq_db import ALL_FOLDERS, HEADER, HEX_RE, RAW16_MD5_RE, friend_names, group_names, pragmas


DATABASES = ("nt_msg", "group_info", "profile_info")
CHAT_TABLES = {"group_msg_table": ("group", "40027"), "c2c_msg_table": ("friend", "40021")}
PLAN_HEADER = ("path", "bytes", "md5", "mtime_ns", "device", "inode")
MEDIA_STEM = re.compile(r"([0-9a-f]{32})(?:_\d{1,4})?", re.I | re.ASCII)


def write_atomic(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as output:
        temp = Path(output.name)
    try:
        temp.write_bytes(data)
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def file_version(info):
    return [info.st_size, info.st_mtime_ns, info.st_dev, info.st_ino]


def sources(ntqq):
    versions = {}
    for name in DATABASES:
        db = ntqq / "nt_db" / f"{name}.db"
        versions[db.name] = file_version(db.stat())
        for suffix in ("-wal", "-journal"):
            sidecar = db.with_name(db.name + suffix)
            try:
                info = sidecar.stat()
            except FileNotFoundError:
                continue
            if info.st_size:
                if suffix == "-journal":
                    raise ValueError(f"Pending rollback journal: {sidecar}")
                versions[sidecar.name] = file_version(info)
    return versions


def require_qq_closed():
    if os.name == "nt":
        result = subprocess.run(
            ["tasklist.exe", "/FI", "IMAGENAME eq QQ.exe", "/FO", "CSV", "/NH"],
            capture_output=True, check=True,
        )
        if b'"qq.exe"' in result.stdout.lower():
            raise ValueError("Exit QQ from its tray menu before continuing.")


def open_plain(path):
    return sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro&immutable=1", uri=True)


def detect_hmac(exe, encrypted, key, preferred):
    order = []
    if preferred and preferred != "AUTO":
        order.append(preferred)
    for cand in ("HMAC_SHA512", "HMAC_SHA1", "HMAC_SHA256"):
        if cand not in order:
            order.append(cand)
    last_err = ""
    for hm in order:
        sql = ".bail on\n" + pragmas(key, hmac=hm) + "SELECT count(*) FROM sqlite_master;\n"
        r = subprocess.run([str(exe), "-batch", str(encrypted)], input=sql.encode("utf-8"), capture_output=True)
        out_lines = [x.strip() for x in r.stdout.decode("utf-8", "replace").splitlines() if x.strip()]
        if r.returncode == 0 and any(x.isdigit() for x in out_lines):
            return hm
        last_err = r.stderr.decode("utf-8", "replace").strip()
    raise ValueError(f"Unable to unlock {encrypted.name} with any HMAC (SHA512/SHA1/SHA256). Last error: {last_err[:180]}")


def export_nt_msg_resilient(exe, encrypted, plain, key, hmac):
    plain.unlink(missing_ok=True)
    prag = pragmas(key, hmac=hmac)
    r_tables = subprocess.run(
        [str(exe), "-batch", str(encrypted)],
        input=(prag + "SELECT name FROM sqlite_master WHERE type='table';\n").encode("utf-8"),
        capture_output=True,
    )
    table_names = [
        x.strip() for x in r_tables.stdout.decode("utf-8", "replace").splitlines()
        if x.strip() and x.strip().lower() != "ok"
    ]
    r_codes = subprocess.run(
        [str(exe), "-batch", str(encrypted)],
        input=(prag + 'SELECT DISTINCT "40027" FROM group_msg_table;\n').encode("utf-8"),
        capture_output=True,
    )
    codes = sorted({
        int(x.strip()) for x in r_codes.stdout.decode("utf-8", "replace").splitlines()
        if x.strip().isdigit()
    })
    print(f"  Resilient export for nt_msg.db ({hmac}): {len(codes)} groups via index...", flush=True)
    escaped = plain.as_posix().replace("'", "''")
    lines = [
        ".bail off",
        prag,
        f"ATTACH DATABASE '{escaped}' AS plain KEY '';",
        'CREATE TABLE plain.group_msg_table ("40027" INTEGER, "40800" BLOB);',
        'CREATE TABLE plain.c2c_msg_table ("40021" TEXT, "40800" BLOB);',
        'CREATE TABLE plain.dataline_msg_table ("40800" BLOB);',
        'INSERT INTO plain.c2c_msg_table SELECT "40021", "40800" FROM main.c2c_msg_table;',
    ]
    if "dataline_msg_table" in table_names:
        lines.append('INSERT INTO plain.dataline_msg_table SELECT "40800" FROM main.dataline_msg_table;')
    for extra in ("discuss_msg_table", "c2c_temp_msg_table", "service_assistant_msg_table"):
        if extra in table_names:
            lines.append(f'CREATE TABLE plain.{ident(extra)} ("40800" BLOB);')
            lines.append(f'INSERT INTO plain.{ident(extra)} SELECT "40800" FROM main.{ident(extra)};')
    for code in codes:
        lines.append(f'INSERT INTO plain.group_msg_table SELECT "40027", "40800" FROM main.group_msg_table WHERE "40027"={code};')
    lines.append("DETACH DATABASE plain;")
    subprocess.run([str(exe), "-batch", str(encrypted)], input=("\n".join(lines) + "\n").encode("utf-8"), capture_output=True)
    if not plain.is_file() or plain.stat().st_size == 0:
        raise ValueError("Resilient export for nt_msg.db produced no output.")
    with closing(open_plain(plain)) as db:
        exported_codes = {int(r[0]) for r in db.execute('SELECT DISTINCT "40027" FROM group_msg_table') if r[0] is not None}
        g_rows = db.execute("SELECT count(*) FROM group_msg_table").fetchone()[0]
        c_rows = db.execute("SELECT count(*) FROM c2c_msg_table").fetchone()[0]
    skipped = sorted(set(codes) - exported_codes)
    print(f"  Resilient export done: {g_rows:,} group msgs ({len(exported_codes)}/{len(codes)} groups), {c_rows:,} friend msgs.", flush=True)
    if skipped:
        print(f"  [Note] Skipped {len(skipped)} group(s) containing a malformed DB page: {skipped}", flush=True)
    return skipped


def export_database(source_dir, name, stage, exe, key, hmac):
    source = source_dir / f"{name}.db"
    encrypted = stage / f"{name}.clean.db"
    plain = stage / f"{name}.plain.db"
    if source.stat().st_size <= HEADER:
        raise ValueError(f"Database is too short: {source}")
    with source.open("rb") as raw, encrypted.open("wb") as copy:
        raw.seek(HEADER)
        shutil.copyfileobj(raw, copy, length=8 * 1024 * 1024)
    wal = source.with_name(source.name + "-wal")
    if wal.exists() and wal.stat().st_size:
        with wal.open("rb") as raw, Path(str(encrypted) + "-wal").open("wb") as copy:
            magic = raw.read(4)
            if magic not in (b"7\x7f\x06\x82", b"7\x7f\x06\x83"):
                raise ValueError(f"Unrecognized WAL header: {wal}")
            copy.write(magic)
            shutil.copyfileobj(raw, copy)
    active_hmac = detect_hmac(exe, encrypted, key, hmac)
    print(f"  Unlocked {source.name} using {active_hmac}", flush=True)
    skipped_groups = []
    escaped = plain.as_posix().replace("'", "''")
    sql = (".bail on\n" + pragmas(key, hmac=active_hmac)
           + "SELECT count(*) FROM sqlite_master;\n"
           + f"ATTACH DATABASE '{escaped}' AS plain KEY '';\n"
           + "SELECT sqlcipher_export('plain');\nDETACH DATABASE plain;\n")
    result = subprocess.run([str(exe), "-batch", str(encrypted)], input=sql.encode("utf-8"),
                            capture_output=True)
    err_text = result.stderr.decode("utf-8", "replace").strip()
    if result.returncode or err_text or not plain.is_file():
        if name == "nt_msg" and "malformed" in err_text.lower():
            skipped_groups = export_nt_msg_resilient(exe, encrypted, plain, key, active_hmac)
        else:
            raise ValueError(f"SQLCipher export failed for {source.name} ({active_hmac}): {err_text[:200]}")
    with closing(open_plain(plain)) as db:
        if db.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
            raise ValueError(f"SQLite integrity check failed: {plain}")
    for suffix in ("", "-wal", "-shm"):
        Path(str(encrypted) + suffix).unlink(missing_ok=True)
    return skipped_groups


def capture(args):
    require_qq_closed()
    key = sys.stdin.readline().rstrip("\r\n")
    if len(key) != 16 or "\x00" in key:
        raise ValueError("Expected a 16-character database passphrase on standard input.")
    before = sources(args.ntqq)
    previous = list(args.work.glob("snapshot-*"))
    stage = Path(tempfile.mkdtemp(prefix=".snapshot-export-", dir=args.work))
    skipped_groups = []
    try:
        for name in DATABASES:
            print(f"Exporting {name}.db", flush=True)
            sk = export_database(args.ntqq / "nt_db", name, stage, args.sqlcipher, key, args.hmac)
            if sk:
                skipped_groups.extend(sk)
        require_qq_closed()
        if sources(args.ntqq) != before:
            raise ValueError("QQ databases changed during export. Repeat with QQ closed.")
        published = stage.with_name(stage.name.replace(".snapshot-export-", "snapshot-", 1))
        stage.rename(published)
        stage = published
        snapshots = {"directory": stage.name, "ntqq": str(args.ntqq), "sources": before,
                     "skipped_groups": skipped_groups,
                     "plaintext": {name: file_version((stage / f"{name}.plain.db").stat())
                                   for name in DATABASES}}
        write_atomic(args.work / "snapshot.json", json.dumps(snapshots).encode("utf-8"))
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)
        raise

    # Prune only folders already present before this export began.
    pruned = 0
    for old_dir in previous:
        try:
            info = old_dir.lstat()
            if old_dir != stage and stat.S_ISDIR(info.st_mode) and not is_reparse(info):
                shutil.rmtree(old_dir)
                pruned += 1
        except OSError:
            pass
    if pruned:
        print(f"Cleaned {pruned} obsolete snapshot folder(s).", flush=True)
    print(f"Plaintext databases: {stage}")


def snapshot(args, fresh=False):
    manifest = json.loads((args.work / "snapshot.json").read_bytes())
    if manifest["ntqq"] != str(args.ntqq):
        raise ValueError("Snapshot belongs to a different QQ directory.")
    if fresh:
        require_qq_closed()
        if sources(args.ntqq) != manifest["sources"]:
            raise ValueError("QQ databases changed. Run analyze to export a fresh snapshot.")
    folder = args.work / manifest["directory"]
    if folder.resolve().parent != args.work:
        raise ValueError("Invalid snapshot directory.")
    for name in DATABASES:
        if file_version((folder / f"{name}.plain.db").stat()) != manifest["plaintext"][name]:
            raise ValueError("A plaintext database changed. Run analyze again.")
    return folder, manifest


def is_reparse(info):
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def raise_walk_error(error):
    raise error


def index_media(ntqq, folders):
    root = ntqq / "nt_data"
    if is_reparse(root.lstat()):
        raise ValueError(f"Reparse point: {root}")
    index = defaultdict(list)
    for folder in folders:
        start = root / folder
        try:
            info = start.lstat()
        except FileNotFoundError:
            continue
        if is_reparse(info) or not stat.S_ISDIR(info.st_mode):
            raise ValueError(f"Invalid media folder: {start}")
        for directory, dirs, files in os.walk(start, onerror=raise_walk_error):
            parent = Path(directory)
            dirs[:] = [d for d in dirs if not is_reparse((parent / d).lstat())]
            for filename in files:
                match = MEDIA_STEM.fullmatch(Path(filename).stem)
                if match:
                    path = parent / filename
                    info = path.lstat()
                    if not is_reparse(info) and stat.S_ISREG(info.st_mode):
                        index[match[1].lower()].append((str(path), *file_version(info)))
    return index


def ident(value):
    return '"' + value.replace('"', '""') + '"'


def message_refs(db, index, include_other=False):
    tables = {name: {column[1] for column in db.execute(f"PRAGMA table_info({ident(name)})")}
              for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    for name, (_, id_column) in CHAT_TABLES.items():
        if not {id_column, "40800"} <= tables.get(name, set()):
            raise ValueError(f"Unsupported message schema in {name}.")
    if include_other and "dataline_msg_table" in tables and "40800" not in tables["dataline_msg_table"]:
        raise ValueError("Unsupported message schema in dataline_msg_table.")
    raw16_index = {}
    for h in index:
        if len(h) == 32:
            try:
                raw16_index[bytes.fromhex(h)] = h
            except ValueError:
                pass
    for name, columns in tables.items():
        if name in CHAT_TABLES:
            kind, id_column = CHAT_TABLES[name]
            id_sql = f"CAST({ident(id_column)} AS TEXT)"
        elif include_other and "40800" in columns:
            kind, id_sql = "", "NULL"
        else:
            continue
        for chat_id, payload in db.execute(f'SELECT {id_sql}, CAST("40800" AS BLOB) FROM {ident(name)}'):
            if not payload:
                continue
            hashes = {h for m in HEX_RE.finditer(payload)
                      if (h := m.group().decode("ascii").lower()) in index}
            if b"\x16\x10" in payload:
                for m in RAW16_MD5_RE.finditer(payload):
                    h = raw16_index.get(m.group(1))
                    if h is not None:
                        hashes.add(h)
            if hashes:
                yield (kind, chat_id), hashes


def usage(args):
    folder, _ = snapshot(args)
    index = index_media(args.ntqq, args.folders)
    refs = defaultdict(set)
    with closing(open_plain(folder / "nt_msg.plain.db")) as db:
        for chat, hashes in message_refs(db, index):
            refs[chat].update(hashes)
    groups = {str(k): v for k, v in group_names(folder / "group_info.plain.db").items()}
    friends = friend_names(folder / "profile_info.plain.db")
    for kind, label in (("group", "groups"), ("friend", "friends")):
        rows = []
        for (chat_kind, chat_id), hashes in refs.items():
            if chat_kind != kind or not chat_id:
                continue
            name, uin = (groups.get(chat_id, ""), "") if kind == "group" else friends.get(chat_id, ("", ""))
            files = [entry for h in hashes for entry in index[h]]
            rows.append(dict(name=name, id=chat_id, qq_number=uin,
                             bytes=sum(entry[1] for entry in files), files=len(files)))
        rows.sort(key=lambda row: (-row["bytes"], row["id"]))
        out = args.work / f"{label}.json"
        write_atomic(out, json.dumps(rows, ensure_ascii=False, indent=2).encode("utf-8"))
        print(f"\n{label.title()} | Top 20 by size | All {len(rows)} rows: {out}")
        print(f'{"Name":<26} {"Plan ID":<28} {"GiB":>12} {"Files":>8}')
        for row in rows[:20]:
            name = " ".join(str(row["name"] or "").split())[:26] or "(unnamed)"
            print(f'{name:<26} {row["id"]:<28} {row["bytes"] / 1024**3:12.6f} {row["files"]:8}')


def plan_paths(args):
    folder, manifest = snapshot(args, fresh=True)
    selected = {("group", group) for group in args.group} | {("friend", friend) for friend in args.friend}
    if not selected:
        raise ValueError("Specify at least one --group or --friend ID from the ranking.")
    index = index_media(args.ntqq, args.folders)
    wanted, protected, found = set(), set(), set()
    with closing(open_plain(folder / "nt_msg.plain.db")) as db:
        for chat, hashes in message_refs(db, index, include_other=True):
            if chat in selected:
                wanted.update(hashes)
                found.add(chat)
            else:
                protected.update(hashes)
    if found != selected:
        raise ValueError(f"IDs not found: {', '.join(f'{kind} {id_}' for kind, id_ in sorted(selected - found))}")
    rows = [(path, size, md5, modified, device, inode) for md5 in wanted - protected
            for path, size, modified, device, inode in index[md5]]
    rows.sort(key=lambda row: (-row[1], row[0]))
    if snapshot(args, fresh=True)[1] != manifest:
        raise ValueError("Snapshot changed during planning.")
    contents = csv_bytes(PLAN_HEADER, rows)
    write_atomic(args.work / "cleanup-plan.csv", contents)
    permit = {"digest": hashlib.sha256(contents).hexdigest(), "snapshot": manifest, "previewed": False}
    write_atomic(args.work / "cleanup-plan.json", json.dumps(permit).encode("utf-8"))
    print(f"{len(rows)} files, {sum(row[1] for row in rows) / 1024**3:.6f} GiB. "
          f"Protected {len(wanted & protected)} shared MD5s.")
    print(args.work / "cleanup-plan.csv")


def csv_bytes(header, rows):
    out = io.StringIO(newline="")
    writer = csv.writer(out)
    writer.writerow(header)
    writer.writerows(rows)
    return out.getvalue().encode("utf-8-sig")


def validate_target(root, path, md5, version):
    parts = path.relative_to(root).parts
    match = MEDIA_STEM.fullmatch(path.stem)
    if (len(parts) < 2 or ".." in parts or parts[0] not in ALL_FOLDERS or not match
            or match[1].lower() != md5):
        raise ValueError(f"Invalid cleanup path: {path}")
    for directory in (root, *reversed(path.parents[:len(parts) - 1])):
        if is_reparse(directory.lstat()):
            raise ValueError(f"Reparse point: {directory}")
    info = path.lstat()
    if is_reparse(info) or not stat.S_ISREG(info.st_mode) or file_version(info) != version:
        raise ValueError(f"Media changed since planning: {path}")


def delete(args):
    _, manifest = snapshot(args, fresh=True)
    plan = (args.work / "cleanup-plan.csv").read_bytes()
    meta_path = args.work / "cleanup-plan.json"
    permit = json.loads(meta_path.read_bytes())
    if permit["snapshot"] != manifest or permit["digest"] != hashlib.sha256(plan).hexdigest():
        raise ValueError("Plan or snapshot changed. Generate a new plan.")
    if args.apply and not permit["previewed"]:
        raise ValueError("Run delete --dry-run on this plan first.")
    rows = list(csv.DictReader(io.StringIO(plan.decode("utf-8-sig"), newline="")))
    root = args.ntqq / "nt_data"
    targets = [(Path(row["path"]), row["md5"],
                [int(row[key]) for key in ("bytes", "mtime_ns", "device", "inode")]) for row in rows]
    for path, md5, version in targets:
        validate_target(root, path, md5, version)
    if args.dry_run:
        permit["previewed"] = True
        write_atomic(meta_path, json.dumps(permit).encode("utf-8"))
        print(f"Would delete {len(targets)} files, {sum(v[0] for _, _, v in targets) / 1024**3:.6f} GiB.")
        print(f"Review {args.work / 'cleanup-plan.csv'}")
        return
    if snapshot(args, fresh=True)[1] != manifest:
        raise ValueError("Snapshot changed before cleanup.")
    log = args.work / "deleted.csv"
    with log.open("w", encoding="utf-8-sig", newline="") as output:
        writer = csv.writer(output)
        writer.writerow(("path", "bytes"))
        for path, md5, version in targets:
            validate_target(root, path, md5, version)
            path.unlink()
            writer.writerow((path, version[0]))
            output.flush()
    print(f"Deleted {len(targets)} files. Log: {log}")


def parse_folders(value):
    folders = tuple(dict.fromkeys(part.strip() for part in value.split(",")))
    if not set(folders) <= set(ALL_FOLDERS):
        raise argparse.ArgumentTypeError(f"Choose folders from {','.join(ALL_FOLDERS)}.")
    return folders


def main():
    for _stream in (sys.stdout, sys.stderr):
        if _stream is not None and hasattr(_stream, "reconfigure"):
            try:
                _stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ntqq", type=Path, required=True)
    parser.add_argument("--work", type=Path, required=True)
    parser.add_argument("--sqlcipher", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    analyze = commands.add_parser("analyze", help="export three DBs using the passphrase on stdin, then rank")
    analyze.add_argument("--hmac", choices=("AUTO", "HMAC_SHA1", "HMAC_SHA256", "HMAC_SHA512"), default="AUTO")
    rank = commands.add_parser("usage", help="rank chats from an existing snapshot")
    planner = commands.add_parser("plan", help="write a CSV for selected groups and friends")
    planner.add_argument("--group", action="append", default=[], metavar="ID")
    planner.add_argument("--friend", action="append", default=[], metavar="UID")
    for command in (analyze, rank, planner):
        command.add_argument("--folders", type=parse_folders, default=ALL_FOLDERS)
    cleanup = commands.add_parser("delete", help="preview or apply the current per-chat CSV")
    action = cleanup.add_mutually_exclusive_group(required=True)
    action.add_argument("--dry-run", action="store_true")
    action.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    try:
        args.ntqq, args.work = args.ntqq.resolve(), args.work.resolve()
        if args.work.is_relative_to(args.ntqq) or args.ntqq.is_relative_to(args.work):
            raise ValueError("Work and QQ directories must be separate.")
        if args.command == "analyze":
            if not args.sqlcipher or not args.sqlcipher.is_file():
                raise ValueError("Specify a valid --sqlcipher executable.")
            args.work.mkdir(parents=True, exist_ok=True)
            capture(args)
            usage(args)
        else:
            {"usage": usage, "plan": plan_paths, "delete": delete}[args.command](args)
    except (ValueError, OSError, KeyError, sqlite3.Error, subprocess.SubprocessError) as exc:
        parser.exit(1, f"Error: {exc}\n")


if __name__ == "__main__":
    main()
