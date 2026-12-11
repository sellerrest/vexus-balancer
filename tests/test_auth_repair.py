import contextlib
import importlib.util
import io
import os
from pathlib import Path
import stat
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('repair_node_auth', Path(__file__).resolve().parents[1] / 'scripts/repair_node_auth.py')
repair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(repair)


@unittest.skipUnless(os.name == 'posix', 'Linux file ownership and symlinks')
class AuthRepairTests(unittest.TestCase):
    def test_restore_keeps_backup_and_private_permissions(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'api-token.txt'
            path.write_text('old-key-value')
            with contextlib.redirect_stdout(io.StringIO()):
                repair.restore_active_key(path, 'verified-active-key')
            self.assertEqual(path.read_text().strip(), 'verified-active-key')
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            backups = list(Path(folder).glob('api-token.before-auth-repair.*.txt'))
            self.assertEqual(len(backups), 1)
            self.assertEqual(backups[0].read_text(), 'old-key-value')
            self.assertEqual(stat.S_IMODE(backups[0].stat().st_mode), 0o600)

    def test_restore_missing_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'api-token.txt'
            with contextlib.redirect_stdout(io.StringIO()):
                repair.restore_active_key(path, 'verified-active-key')
            self.assertEqual(path.read_text().strip(), 'verified-active-key')

    def test_symlink_is_not_overwritten(self):
        with tempfile.TemporaryDirectory() as folder:
            target = Path(folder) / 'actual'
            target.write_text('original')
            link = Path(folder) / 'api-token.txt'
            link.symlink_to(target)
            with self.assertRaises(ValueError):
                repair.restore_active_key(link, 'replacement')
            self.assertEqual(target.read_text(), 'original')


if __name__ == '__main__':
    unittest.main()
