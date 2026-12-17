from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import spill_audit as audit


class AuditTest(unittest.TestCase):
    def test_nested_notice(self):
        def message(name):
            return f'[output-spill] Omitted ~12 KB. Full output saved to:\n  /tmp/pi-output-spill/{name}-123.txt\nInspect with rg'
        row = dict(id='real', text=message('old')+'\n'+message('real'))
        self.assertTrue(audit.notice(row)[1].endswith('real-123.txt'))
        row['id'] = 'another'
        self.assertIsNone(audit.notice(row))

    def test_followups_and_missing_files(self):
        with tempfile.TemporaryDirectory() as d, patch.object(audit, "SPILLS", Path(d)/"pi-output-spill"), \
                patch.object(audit, 'STATE', Path(d)), subprocess.Popen(
                    ['node', str(audit.ROOT/'spill_replay.mjs')], stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE, text=True) as proc:
            try:
                audit.SPILLS.mkdir()
                p = audit.SPILLS/'id-ab1234.txt'
                raw = ('line\n'*2000 + 'app.c:15:3: error: bad pointer\n' + 'last\n'*2000)
                p.write_text(raw)
                summary = f'line\n\n[output-spill] Omitted ~16 KB. Full output saved to:\n  {p}\nInspect with rg'
                def row(tool, text, **args):
                    return dict(id='id', text=text, timestamp=1, session='s', args=args,
                                failed=True, tool=tool)
                rows = [row('bash', summary), row('read','result',path=str(p)),
                        row('bash','match',command=f'rg error {p}'), row('bash','other',command='rg error log')]
                live, replay = audit.analyze(rows, proc, capture=True)
                self.assertEqual(replay['first'], 1)
                p.unlink()
                live, replay = audit.analyze(rows, proc)
                self.assertEqual(live['revisited'], 1)
                self.assertEqual(live['reads'], 1)
                excerpt = summary + '\n[output-spill] Error excerpts from omitted middle'
                cohort, _ = audit.analyze([row('bash', excerpt), rows[1]], proc)
                self.assertEqual(cohort['revisited_with_excerpt'], 1)
                self.assertEqual(cohort['excerpt_follow_tokens'], cohort['follow_tokens'])
                self.assertEqual(live['searches'], 1)
                self.assertEqual(live['possible_searches'], 1)
                self.assertEqual(live['net_after_all_links'], audit.tokens(raw)-audit.tokens(summary)-live['follow_tokens'])
                for f in Path(d).glob('*.json'):
                    self.assertNotIn('bad pointer', f.read_text())
                    f.unlink()
                p.write_text('line\n' * 2100)
                small, replay = audit.analyze(rows, proc)
                self.assertEqual(small['below_threshold'], 1)
                self.assertEqual(replay, {})
                p.unlink()
                p.symlink_to(__file__)
                live, _ = audit.analyze(rows, proc)
                self.assertEqual(live['missing'], 1)
                self.assertNotIn('gross', live)
            finally:
                proc.stdin.close()
                proc.stdout.close()


if __name__ == '__main__':
    unittest.main()
