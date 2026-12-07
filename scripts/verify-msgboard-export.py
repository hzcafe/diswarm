"""Import a Diswarm channel ZIP into a fresh loopback msgboard and read back its contents."""

import argparse
from collections import Counter
from contextlib import closing
from hashlib import sha256
import json
import re
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    parser.add_argument("bundle", type=Path)
    args = parser.parse_args()
    checkout = args.checkout.resolve()
    revision = subprocess.check_output(["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True).strip()
    if revision != "f4a33aeae6965e7826d6c4b1410d05f312dfb5b2":
        parser.error("Use the pinned msgboard checkout.")
    sys.path[:0] = [str(checkout), str(checkout / "src")]
    from msgboard import db
    from tests.conftest import Env
    from tests.test_transfer import load, unpack

    data = args.bundle.read_bytes()
    manifest, blobs = unpack(data)
    source = manifest["source"]
    assert source["board_url"].startswith("https://diswarm.invalid/boards/")
    with TemporaryDirectory() as temp:
        target = Env(Path(temp) / "target")
        try:
            _, _, reader = target.human("acceptance-reader")
            dest = target.op.create_channel("transfer-check")["id"]

            def transfer(dry=False):
                res = load(target, dest, data, dry=dry)
                assert res.status_code == 200, res.text
                return res.json()

            before = target.op.people()
            existing = {person["external_id"].lower() for person in before}
            preview = transfer(True)
            assert target.op.people() == before
            assert preview["can_import"] and target.op.read(dest)["messages"] == []
            transfer()
            rows = []
            while page := target.op.read(dest, after=rows[-1]["seq"] if rows else 0)["messages"]:
                rows.extend(page)
            original = {r["imported_from"]["message_id"]: r for r in rows}
            ordered = sorted(manifest["messages"], key=lambda m: (m["created_at"], m["seq"], m["id"]))
            assert list(original) == [m["id"] for m in ordered]
            for m in ordered:
                row = original[m["id"]]
                assert row["history"] and not row["mentions"]
                assert row["imported_from"]["board_url"] == source["board_url"]
                assert row["imported_from"]["channel_id"] == source["channel_id"]
                assert row["reply_to"] == (original[m["reply_to"]]["id"] if m["reply_to"] else None)
                assert row["created_at"] == m["created_at"] and row["edited_at"] == m["edited_at"]
                if "/v1/" not in m["body"] and "#file/" not in m["body"]:
                    assert row["body"] == m["body"]
                if m["body"].startswith("latest @all @operator msg 123"):
                    inline = re.search(r"!\[screen\]\(/v1/attachments/(att_[\w-]+)\)", row["body"])
                    assert inline and "/v1/storage/alice/design.png" in row["body"] and "msg 123" in row["body"]
                    image = next(a for a in manifest["attachments"] if a["filename"] == "screen.png")
                    assert sha256(target.op.download(inline[1])).hexdigest() == image["sha256"]
                assert len(row["attachments"]) == len(m["attachments"])
                for old, new in zip(m["attachments"], row["attachments"]):
                    descriptor = next(a for a in manifest["attachments"] if a["id"] == old)
                    assert sha256(target.op.download(new)).hexdigest() == descriptor["sha256"]
            people = {p["id"]: p["external_id"] for p in manifest["principals"]}
            with closing(db.connect(target.data_dir / "board.db")) as conn:
                for p in manifest["principals"]:
                    row = conn.execute("SELECT id,identity_type,disabled FROM principals WHERE external_id=? COLLATE NOCASE",
                                       (p["external_id"],)).fetchone()
                    assert row["identity_type"] == p["identity_type"]
                    if p["external_id"].lower() not in existing:
                        assert row["disabled"], "A historical author unexpectedly received an active account"
                    if row["disabled"]:
                        assert not conn.execute("SELECT 1 FROM credentials WHERE principal_id=?", (row["id"],)).fetchone()
                for m in ordered:
                    row = conn.execute("SELECT p.external_id FROM messages m JOIN principals p ON p.id=m.sender_id WHERE m.id=?",
                                       (original[m["id"]]["id"],)).fetchone()
                    assert row[0] == people[m["sender_id"]]
                reactions = conn.execute("""SELECT r.message_id,p.external_id,r.emoji,r.created_at FROM message_reactions r
                    JOIN principals p ON p.id=r.principal_id JOIN messages m ON m.id=r.message_id WHERE m.channel_id=?""", (dest,))
                assert set(map(tuple, reactions)) == {(original[r["message_id"]]["id"], people[r["principal_id"]], r["emoji"], r["created_at"]) for r in manifest["reactions"]}
                actual = Counter()
                for f in conn.execute("""SELECT a.id,a.filename,a.created_at,p.external_id FROM attachments a
                    JOIN principals p ON p.id=a.uploader_id WHERE a.channel_id=?""", (dest,)):
                    actual[(f["filename"], f["created_at"], f["external_id"], sha256(target.op.download(f["id"])).hexdigest())] += 1
                assert actual == Counter((f["filename"], f["created_at"], people[f["uploader_id"]], f["sha256"]) for f in manifest["attachments"])
            for f in manifest["storage_files"]:
                assert sha256(target.op.storage_get(f["path"], handle=people[f["owner_id"]])).hexdigest() == f["sha256"]
            if manifest["doc"] and "/v1/" not in manifest["doc"]["body"]:
                assert target.op.doc(dest)["body"] == manifest["doc"]["body"]
            assert reader.activity_page(channels=[dest])["messages"] == []
            listing = next(c for c in reader.list_channels() if c["id"] == dest)
            assert all(listing[k] == 0 for k in ("unread", "for_me", "threads_for_me"))
            if any(m["body"] == "native final" for m in ordered):
                assert target.op.search("native final", channel=dest)["total"] == 1
            live = target.op.post(dest, "post-transfer live message")
            replay = transfer()
            assert replay["already_imported"] and not any(replay["would_create"].values())
            assert [r["id"] for r in reader.activity_page(channels=[dest])["messages"]] == [live["id"]]
            print(json.dumps({"upstream": revision, "zipSha256": sha256(data).hexdigest(), "source": source,
                              "messages": len(rows), "reactions": len(manifest["reactions"]), "verifiedBlobs": len(blobs),
                              "historicalActivity": 0, "liveActivity": 1, "replayCreated": 0}))
        finally:
            target.close()


if __name__ == "__main__":
    main()
