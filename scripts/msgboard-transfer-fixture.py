"""Make a reviewed public-channel ZIP and an independent msgboard read-back for Diswarm acceptance."""

import argparse
from contextlib import ExitStack, closing
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory


PINNED_REVISION = "f4a33aeae6965e7826d6c4b1410d05f312dfb5b2"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path, help="Pinned upstream msgboard checkout with its test dependencies installed")
    parser.add_argument("output", type=Path, help="New directory for the bundle and its reference receipt")
    args = parser.parse_args()
    checkout = args.checkout.resolve()
    revision = subprocess.check_output(["git", "-C", str(checkout), "rev-parse", "HEAD"], text=True).strip()
    if revision != PINNED_REVISION:
        parser.error("Check out msgboard at " + PINNED_REVISION + ", the revision this fixture was verified against.")
    if args.output.exists():
        parser.error("Choose a new output directory to preserve the previous bundle.")
    sys.path[:0] = [str(checkout), str(checkout / "src")]
    from msgboard import db
    from tests.conftest import Env
    from tests.test_transfer import export, fixture_history, load, unpack

    with TemporaryDirectory() as temp, ExitStack() as services:
        source = Env(Path(temp) / "source")
        services.callback(source.close)
        target = Env(Path(temp) / "target")
        services.callback(target.close)
        channel, _, root, parent, child = fixture_history(source)
        exported = export(source, channel)
        exported.raise_for_status()
        bundle = exported.content
        manifest, files = unpack(bundle)
        file_hashes = {name: sha256(data).hexdigest() for name, data in sorted(files.items())}
        assert all(name == "blobs/" + digest for name, digest in file_hashes.items())
        _, _, reader = target.human("alice")
        dest = target.op.create_channel("archive")["id"]

        def transfer(dry=False):
            response = load(target, dest, bundle, dry=dry)
            response.raise_for_status()
            return response.json()

        preview = transfer(dry=True)
        assert preview["can_import"] and target.op.read(dest)["messages"] == []
        transfer()
        rows = target.op.read(dest)["messages"]
        original = {r["imported_from"]["message_id"]: r for r in rows}
        source_order = [r["imported_from"]["message_id"] for r in rows]
        assert source_order == [root["id"], child["id"], parent["id"]]
        assert original[child["id"]]["reply_to"] == original[parent["id"]]["id"]
        assert all(r["history"] and not r["mentions"] for r in rows)
        assert target.op.search("latest", channel=dest)["total"] == 1
        assert reader.activity_page(channels=[dest])["messages"] == []
        listing = next(c for c in reader.list_channels() if c["id"] == dest)
        assert all(listing[key] == 0 for key in ("unread", "for_me", "threads_for_me"))
        with closing(db.connect(target.data_dir / "board.db")) as connection:
            ghosts = [dict(row) for row in connection.execute(
                """SELECT external_id,disabled,
                   (SELECT COUNT(*) FROM credentials WHERE principal_id=principals.id) credentials
                   FROM principals WHERE external_id IN ('missing-agent','reactor') ORDER BY external_id"""
            )]
        assert len(ghosts) == 2 and all(g["disabled"] and g["credentials"] == 0 for g in ghosts)
        assert target.op.download(original[parent["id"]]["attachments"][0]) == b"attachment bytes"
        assert reader.storage_get("design.png") == b"storage image"
        live = target.op.post(dest, "new message @alice")
        replay = transfer()
        assert replay["already_imported"] and not any(replay["would_create"].values())
        activity = reader.activity_page(channels=[dest])["messages"]
        assert [r["id"] for r in activity] == [live["id"]]
        proof = {
            "upstream": revision, "zipSha256": sha256(bundle).hexdigest(), "zipBytes": len(bundle),
            "sourceChannel": channel, "sourceOrder": source_order,
            "sourceReplies": [[parent["id"], root["id"]], [child["id"], parent["id"]]],
            "counts": preview["counts"], "document": target.op.doc(dest)["body"],
            "files": file_hashes, "ghosts": ghosts,
            "attachmentNames": [a["filename"] for a in manifest["attachments"]],
            "historicalActivity": 0, "activityAfterLivePost": len(activity), "createdOnReplay": replay["would_create"]
        }

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.output.parent) as stage:
        pending = Path(stage) / "checked"
        pending.mkdir()
        (pending / "channel.zip").write_bytes(bundle)
        (pending / "reference.json").write_text(json.dumps(proof, indent=2) + "\n")
        pending.rename(args.output)
    print(args.output, proof["zipSha256"])


if __name__ == "__main__":
    main()
