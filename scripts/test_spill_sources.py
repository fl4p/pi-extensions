import json
import os
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import spill_sources  # noqa: E402


BASE = 1700000000.0


def iso(seconds):
    return datetime.fromtimestamp(seconds, timezone.utc).isoformat().replace("+00:00", "Z")


def write_lines(path, objects):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as handle:
        for obj in objects:
            handle.write(json.dumps(obj) + "\n")


class SpillSourcesTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)
        self._old_home = os.environ.get("HOME")
        os.environ["HOME"] = str(self.home)

    def tearDown(self):
        if self._old_home is None:
            os.environ.pop("HOME", None)
        else:
            os.environ["HOME"] = self._old_home
        self._tmp.cleanup()

    def test_pi_join_filter_dedup_order_and_mtime(self):
        root = self.home / ".pi" / "agent" / "sessions" / "proj"
        a = root / "a.jsonl"
        write_lines(a, [
            {"type": "session", "id": "pi-A", "timestamp": iso(BASE)},
            {
                "type": "message",
                "timestamp": iso(BASE + 1),
                "message": {
                    "role": "assistant",
                    "content": [
                        {"type": "toolCall", "id": "c1", "name": "bash", "arguments": {"command": "echo hi"}},
                        {"type": "toolCall", "id": "c2", "name": "read", "arguments": {"path": "x"}},
                        {"type": "toolCall", "id": "c3", "name": "write", "arguments": {"path": "y"}},
                    ],
                },
            },
            {
                "type": "message",
                "timestamp": iso(BASE + 2),
                "message": {
                    "role": "toolResult", "toolCallId": "c1", "toolName": "bash",
                    "content": [{"type": "text", "text": "one"}], "isError": True,
                    "timestamp": int((BASE + 2) * 1000),
                },
            },
            {
                "type": "message",
                "timestamp": iso(BASE + 3),
                "message": {
                    "role": "toolResult", "toolCallId": "c2", "toolName": "read",
                    "content": [{"type": "text", "text": "file"}], "isError": False,
                    "timestamp": int((BASE + 3) * 1000),
                },
            },
            {
                "type": "message",
                "timestamp": iso(BASE + 3),
                "message": {
                    "role": "toolResult", "toolCallId": "c3", "toolName": "write",
                    "content": [{"type": "text", "text": "ignored"}], "isError": False,
                    "timestamp": int((BASE + 3) * 1000),
                },
            },
        ])
        b = root / "b.jsonl"
        write_lines(b, [
            {"type": "session", "id": "pi-B", "timestamp": iso(BASE)},
            {
                "type": "message",
                "timestamp": iso(BASE + 4),
                "message": {
                    "role": "toolResult", "toolCallId": "c1", "toolName": "bash",
                    "content": [{"type": "text", "text": "one"}], "isError": True,
                    "timestamp": int((BASE + 4) * 1000),
                },
            },
            {
                "type": "message",
                "timestamp": iso(BASE + 4),
                "message": {
                    "role": "toolResult", "toolCallId": "c5", "toolName": "bash",
                    "content": [{"type": "text", "text": "one"}], "isError": False,
                    "timestamp": int((BASE + 4) * 1000),
                },
            },
            {
                "type": "message",
                "timestamp": iso(BASE + 5),
                "message": {
                    "role": "toolResult", "toolCallId": "c1", "toolName": "bash",
                    "content": [{"type": "text", "text": "two"}], "isError": False,
                    "timestamp": int((BASE + 5) * 1000),
                },
            },
        ])
        old = root / "old.jsonl"
        write_lines(old, [
            {"type": "session", "id": "pi-old", "timestamp": iso(BASE)},
            {
                "type": "message",
                "timestamp": iso(BASE + 3),
                "message": {
                    "role": "toolResult", "toolCallId": "old1", "toolName": "bash",
                    "content": [{"type": "text", "text": "stale"}], "isError": False,
                    "timestamp": int((BASE + 3) * 1000),
                },
            },
        ])
        os.utime(a, (BASE + 50, BASE + 50))
        os.utime(b, (BASE + 50, BASE + 50))
        os.utime(old, (BASE - 100, BASE - 100))

        items = list(spill_sources.results("pi", BASE + 2, BASE + 10))
        self.assertEqual([item["id"] for item in items], ["c1", "c2", "c5", "c1"])
        self.assertEqual([item["text"] for item in items], ["one", "file", "one", "two"])
        self.assertEqual(items[0]["args"], {"command": "echo hi"})
        self.assertEqual(items[0]["failed"], True)
        self.assertEqual(items[0]["session"], "pi-A")
        self.assertEqual(items[1]["tool"], "read")
        self.assertEqual(items[1]["args"], {"path": "x"})
        self.assertAlmostEqual(items[0]["timestamp"], BASE + 2)
        self.assertEqual(items[3]["session"], "pi-B")
        self.assertTrue(all(item["tool"] != "write" for item in items))

    def test_claude_and_codex(self):
        claude = self.home / ".claude" / "projects" / "proj" / "sess.jsonl"
        write_lines(claude, [
            {
                "type": "assistant", "sessionId": "claude-A", "timestamp": iso(BASE + 1),
                "message": {"role": "assistant", "content": [
                    {"type": "tool_use", "id": "cl1", "name": "Bash", "input": {"command": "ls"}},
                    {"type": "tool_use", "id": "cl2", "name": "Read", "input": {"file_path": "x"}},
                    {"type": "tool_use", "id": "cl3", "name": "WebFetch", "input": {"url": "http://x"}},
                ]},
            },
            {
                "type": "user", "sessionId": "claude-A", "timestamp": iso(BASE + 2),
                "message": {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "cl1", "content": "boom", "is_error": True},
                    {"type": "tool_result", "tool_use_id": "cl2", "content": "ignored", "is_error": False},
                    {"type": "tool_result", "tool_use_id": "cl3", "is_error": False,
                     "content": [{"type": "text", "text": "part1"}, {"type": "text", "text": "part2"}]},
                ]},
            },
        ])
        os.utime(claude, (BASE + 50, BASE + 50))

        codex = self.home / ".codex" / "sessions" / "2026" / "rollout-x.jsonl"
        write_lines(codex, [
            {"timestamp": iso(BASE), "type": "session_meta", "payload": {"id": "codex-A"}},
            {
                "timestamp": iso(BASE + 1), "type": "response_item",
                "payload": {"type": "function_call", "call_id": "cx1", "name": "exec_command",
                            "arguments": json.dumps({"cmd": "false"})},
            },
            {
                "timestamp": iso(BASE + 2), "type": "response_item",
                "payload": {"type": "function_call_output", "call_id": "cx1",
                            "output": "Chunk ID: x\nWall time: 0.1 seconds\nProcess exited with code 2\nOutput:\nbad\n"},
            },
            {
                "timestamp": iso(BASE + 3), "type": "response_item",
                "payload": {"type": "function_call", "call_id": "cx2", "name": "write_stdin",
                            "arguments": json.dumps({"session_id": 1, "chars": ""})},
            },
            {
                "timestamp": iso(BASE + 3), "type": "response_item",
                "payload": {"type": "function_call_output", "call_id": "cx2",
                            "output": "Process exited with code 0\nOutput:\ndone\n"},
            },
            {
                "timestamp": iso(BASE + 3), "type": "response_item",
                "payload": {"type": "function_call", "call_id": "cx3", "name": "apply_patch",
                            "arguments": json.dumps({"patch": "x"})},
            },
            {
                "timestamp": iso(BASE + 3), "type": "response_item",
                "payload": {"type": "function_call_output", "call_id": "cx3", "output": "patched"},
            },
            {
                "timestamp": iso(BASE + 4), "type": "response_item",
                "payload": {"type": "function_call", "call_id": "cx4", "name": "exec_command",
                            "arguments": json.dumps({"cmd": "false2"})},
            },
            {
                "timestamp": iso(BASE + 4), "type": "response_item",
                "payload": {"type": "function_call_output", "call_id": "cx4",
                            "output": json.dumps({"output": "json out", "metadata": {"exit_code": 3}})},
            },
        ])
        os.utime(codex, (BASE + 50, BASE + 50))

        claude_items = list(spill_sources.results("claude", BASE + 2, BASE + 3))
        self.assertEqual([item["id"] for item in claude_items], ["cl1", "cl3"])
        self.assertEqual([item["tool"] for item in claude_items], ["Bash", "WebFetch"])
        self.assertEqual(claude_items[0]["text"], "boom")
        self.assertEqual(claude_items[0]["failed"], True)
        self.assertEqual(claude_items[0]["args"], {"command": "ls"})
        self.assertEqual(claude_items[0]["session"], "claude-A")
        self.assertEqual(claude_items[1]["text"], "part1\npart2")

        codex_items = list(spill_sources.results("codex", BASE + 2, BASE + 5))
        self.assertEqual([item["id"] for item in codex_items], ["cx1", "cx2", "cx4"])
        self.assertEqual([item["failed"] for item in codex_items], [True, False, True])
        self.assertEqual(codex_items[0]["args"], {"cmd": "false"})
        self.assertEqual(codex_items[0]["session"], "codex-A")
        self.assertEqual(codex_items[2]["text"], "json out")
        self.assertTrue(all(item["tool"] != "apply_patch" for item in codex_items))

    def test_opencode_read_only_dedup_and_filter(self):
        root = self.home / ".local" / "share" / "opencode"
        root.mkdir(parents=True, exist_ok=True)

        def create_db(name, rows):
            path = root / name
            con = sqlite3.connect(str(path))
            con.execute(
                "CREATE TABLE part (id TEXT, message_id TEXT, session_id TEXT, "
                "time_created INTEGER, time_updated INTEGER, data TEXT)"
            )
            con.executemany("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)", rows)
            con.commit()
            con.close()
            os.utime(path, (BASE + 50, BASE + 50))
            return path

        def part(pid, cid, tool, session, created, end, state):
            data = {
                "type": "tool",
                "id": pid,
                "callID": cid,
                "sessionID": session,
                "tool": tool,
                "state": state,
            }
            return (pid, "m1", session, int(created * 1000), int(end * 1000), json.dumps(data))

        main_db = create_db("opencode.db", [
            part("p1", "oc1", "bash", "s1", BASE + 1, BASE + 2, {
                "status": "completed", "input": {"command": "ls"}, "output": "ok",
                "metadata": {"exit": 0}, "time": {"start": int((BASE + 1) * 1000), "end": int((BASE + 2) * 1000)},
            }),
            part("p2", "oc2", "grep", "s1", BASE + 2, BASE + 3, {
                "status": "error", "input": {"pattern": "x"}, "error": "bad grep",
                "metadata": {}, "time": {"start": int((BASE + 2) * 1000), "end": int((BASE + 3) * 1000)},
            }),
            part("p3", "oc3", "read", "s1", BASE + 3, BASE + 3, {
                "status": "completed", "input": {"filePath": "x"}, "output": "ignored",
                "metadata": {}, "time": {"end": int((BASE + 3) * 1000)},
            }),
            part("p4", "oc4", "bash", "s2", BASE + 3, BASE + 4, {
                "status": "completed", "input": {"command": "false"}, "output": "fail",
                "metadata": {"exit": 1}, "time": {"end": int((BASE + 4) * 1000)},
            }),
            part("p5", "oc5", "webfetch", "s2", BASE + 4, BASE + 5, {
                "status": "completed", "input": {"url": "http://x"}, "output": "web",
                "metadata": {}, "time": {"end": int((BASE + 5) * 1000)},
            }),
            part("p6", "oc6", "bash", "s2", BASE + 5, BASE + 6, {
                "status": "completed", "input": {"command": "late"}, "output": "late",
                "metadata": {"exit": 0}, "time": {"end": int((BASE + 6) * 1000)},
            }),
        ])
        create_db("opencode-dev.db", [
            part("d1", "oc1", "bash", "s1", BASE + 1, BASE + 2, {
                "status": "completed", "input": {"command": "ls"}, "output": "ok",
                "metadata": {"exit": 0}, "time": {"end": int((BASE + 2) * 1000)},
            }),
            part("d2", "oc7", "bash", "s1", BASE + 4, BASE + 4, {
                "status": "completed", "input": {"command": "echo ok"}, "output": "ok",
                "metadata": {"exit": 0}, "time": {"end": int((BASE + 4) * 1000)},
            }),
        ])

        items = list(spill_sources.results("opencode", BASE + 2, BASE + 6))
        self.assertEqual([item["id"] for item in items], ["oc1", "oc2", "oc4", "oc5", "oc7"])
        self.assertEqual([item["text"] for item in items], ["ok", "bad grep", "fail", "web", "ok"])
        self.assertEqual([item["failed"] for item in items], [False, True, True, False, False])
        self.assertEqual(items[0]["args"], {"command": "ls"})
        self.assertEqual(items[0]["session"], "s1")
        self.assertAlmostEqual(items[0]["timestamp"], BASE + 2)
        self.assertEqual(items[1]["tool"], "grep")
        self.assertEqual(items[1]["session"], "s1")
        self.assertEqual(items[4]["session"], "s1")
        self.assertEqual(main_db.exists(), True)

    def test_unknown_harness(self):
        with self.assertRaises(ValueError):
            spill_sources.results("other", BASE, BASE + 1)


if __name__ == "__main__":
    unittest.main()
