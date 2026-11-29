import hashlib
import http.server
import importlib.util
import json
import os
from pathlib import Path
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch
import zipfile

MODULE = Path(__file__).parents[2] / 'scripts' / 'fetch-source-export.py'
spec = importlib.util.spec_from_file_location('source_export_helper', MODULE)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


def archive(filename, name='project/src/file.txt', content=b'owned', digest=None, info=None, extra=None, review_digest=None):
    digest = digest or 'sha256:' + hashlib.sha256(content).hexdigest()
    revision = 'sha256:' + 'd' * 64
    manifest = {'schemaVersion': 1, 'kind': 'helpra-portable-source', 'projectId': 'project-owned',
                'contentRevision': revision, 'reviewSnapshotDigest': review_digest or 'sha256:' + hashlib.sha256(b'[]').hexdigest(),
                'threadVersions': [], 'historyRevisions': [revision], 'files': [{'path': name, 'size': len(content), 'sha256': digest}]}
    with zipfile.ZipFile(filename, 'w', compression=zipfile.ZIP_STORED) as output:
        output.writestr(info or name, content)
        if extra:
            output.writestr(extra, b'extra')
        output.writestr('export-manifest.json', json.dumps(manifest))


def restore_archive(filename, destination, expected=None):
    with open(filename, 'rb') as source:
        helper.restore(source, destination, expected, lambda: None)


def ready_value(filename, origin):
    contents = filename.read_bytes()
    future = '2099-01-01T00:00:00Z'
    return {'state': 'ready', 'exportId': 'export-' + 'b' * 64, 'contentRevision': 'sha256:' + 'd' * 64,
            'reviewSnapshotDigest': 'sha256:' + hashlib.sha256(b'[]').hexdigest(), 'size': len(contents),
            'sha256': 'sha256:' + hashlib.sha256(contents).hexdigest(), 'expiresAt': future,
            'download': {'url': origin + '/api/source-exports/export-' + 'b' * 64 + '/4102444800-' + 'c' * 64, 'expiresAt': future}}


class SourceExportHelperTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.zip = self.root / 'owned.zip'
        self.target = self.root / 'new-project'

    def tearDown(self):
        self.temporary.cleanup()

    def test_verified_archive_restores_only_into_new_folder(self):
        archive(self.zip)
        restore_archive(self.zip, self.target)
        self.assertEqual((self.target / 'src/file.txt').read_bytes(), b'owned')
        with self.assertRaises(helper.TransferError):
            restore_archive(self.zip, self.target)
        self.assertEqual((self.target / 'src/file.txt').read_bytes(), b'owned')

    def test_changed_hash_foreign_path_and_unlisted_member_fail_closed(self):
        for options in [dict(digest='sha256:' + '0' * 64), dict(name='project/%2e%2e/escape'), dict(extra='project/foreign')]:
            archive(self.zip, **options)
            with self.assertRaises(helper.TransferError):
                restore_archive(self.zip, self.target)
            self.assertFalse(self.target.exists())
            self.assertFalse((self.root / 'escape').exists())

    def test_review_digest_and_receipt_identity_are_verified(self):
        archive(self.zip, review_digest='sha256:' + '0' * 64)
        with self.assertRaises(helper.TransferError):
            restore_archive(self.zip, self.target)
        archive(self.zip)
        with self.assertRaises(helper.TransferError):
            restore_archive(self.zip, self.target, {'contentRevision': 'sha256:' + '0' * 64,
                                                     'reviewSnapshotDigest': 'sha256:' + hashlib.sha256(b'[]').hexdigest()})
        self.assertFalse(self.target.exists())
        name = 'project/.system/review/threads/thread_one.json'
        members = [{'path': name, 'size': 5, 'sha256': 'sha256:' + hashlib.sha256(b'owned').hexdigest()}]
        review_digest = 'sha256:' + hashlib.sha256(json.dumps(members, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
        archive(self.zip, name=name, review_digest=review_digest)
        restore_archive(self.zip, self.target, {'contentRevision': 'sha256:' + 'd' * 64, 'reviewSnapshotDigest': review_digest})
        self.assertEqual((self.target / '.system/review/threads/thread_one.json').read_bytes(), b'owned')

    def test_symlink_and_special_zip_entries_are_not_extracted(self):
        for kind in [stat.S_IFLNK, stat.S_IFIFO]:
            info = zipfile.ZipInfo('project/src/file.txt')
            info.create_system = 3
            info.external_attr = (kind | 0o600) << 16
            archive(self.zip, info=info)
            with self.assertRaises(helper.TransferError):
                restore_archive(self.zip, self.target)
            self.assertFalse(self.target.exists())

    def test_partial_symlink_and_foreign_origin_are_rejected(self):
        os.symlink('missing', self.root / 'partial')
        future = '2099-01-01T00:00:00Z'
        value = {'state': 'ready', 'exportId': 'export-' + 'b' * 64, 'contentRevision': 'sha256:' + 'd' * 64, 'reviewSnapshotDigest': 'sha256:' + 'e' * 64, 'size': 5, 'sha256': 'sha256:' + 'a' * 64, 'expiresAt': future, 'download': {'url': 'https://allowed.example/api/source-exports/export-' + 'b' * 64 + '/4102444800-' + 'c' * 64, 'expiresAt': future}}
        with self.assertRaises((helper.TransferError, OSError)):
            helper.download_and_restore(value, 'https://allowed.example', self.root / 'partial', self.target)
        with self.assertRaises(helper.TransferError):
            helper.descriptor(value, 'https://other.example')
        with self.assertRaises(helper.TransferError):
            helper.descriptor({**value, 'exportId': 'export-' + 'a' * 64}, 'https://allowed.example')

    def test_https_resume_checks_bytes_and_refuses_redirect(self):
        certificate, key = self.root / 'cert.pem', self.root / 'key.pem'
        subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                        '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
                        '-keyout', str(key), '-out', str(certificate)], check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        archive(self.zip)
        contents = self.zip.read_bytes()
        sha = 'sha256:' + hashlib.sha256(contents).hexdigest()

        class Handler(http.server.BaseHTTPRequestHandler):
            redirect = False
            requests = []

            def log_message(self, _format, *args):
                pass

            def do_GET(self):
                self.requests.append((self.headers.get('Range'), self.headers.get('If-Match')))
                if self.redirect:
                    self.send_response(302)
                    self.send_header('Location', 'https://other.example/')
                    self.end_headers()
                    return
                start = 17 if self.headers.get('Range') else 0
                self.send_response(206 if start else 200)
                self.send_header('ETag', f'"{sha}"')
                self.send_header('Content-Length', str(len(contents) - start))
                if start:
                    self.send_header('Content-Range', f'bytes {start}-{len(contents) - 1}/{len(contents)}')
                self.end_headers()
                self.wfile.write(contents[start:])

        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(certificate, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        old_certificate = os.environ.get('SSL_CERT_FILE')
        os.environ['SSL_CERT_FILE'] = str(certificate)
        origin = f'https://localhost:{server.server_port}'
        future = '2099-01-01T00:00:00Z'
        value = {'state': 'ready', 'exportId': 'export-' + 'b' * 64, 'contentRevision': 'sha256:' + 'd' * 64,
                 'reviewSnapshotDigest': 'sha256:' + hashlib.sha256(b'[]').hexdigest(), 'size': len(contents), 'sha256': sha, 'expiresAt': future,
                 'download': {'url': origin + '/api/source-exports/export-' + 'b' * 64 + '/4102444800-' + 'c' * 64, 'expiresAt': future}}
        part = self.root / 'partial'
        try:
            part.write_bytes(contents[:17]); part.chmod(0o600)
            helper.download_and_restore(value, origin, part, self.target)
            self.assertEqual(part.read_bytes(), contents)
            self.assertEqual(Handler.requests, [('bytes=17-', f'"{sha}"')])
            self.assertEqual((self.target / 'src/file.txt').read_bytes(), b'owned')
            Handler.redirect = True
            part.write_bytes(contents[:17])
            with self.assertRaises(helper.TransferError):
                helper.download_and_restore(value, origin, part, self.root / 'redirect-target')
            self.assertEqual(len(Handler.requests), 2)
            Handler.redirect = False
            cli_target = self.root / 'cli-project'
            result = subprocess.run([sys.executable, '-B', str(MODULE), '--origin', origin, '--destination', str(cli_target)],
                                    input=json.dumps(value), text=True, capture_output=True, timeout=10, env=os.environ.copy())
            self.assertEqual(result.returncode, 0)
            self.assertNotIn(value['download']['url'], result.stdout + result.stderr)
            self.assertEqual((cli_target / 'src/file.txt').read_bytes(), b'owned')
            self.assertTrue((self.root / 'cli-project.download.part').is_file())
        finally:
            if old_certificate is None:
                os.environ.pop('SSL_CERT_FILE', None)
            else:
                os.environ['SSL_CERT_FILE'] = old_certificate
            server.shutdown(); server.server_close(); thread.join()

    def test_replacement_after_verification_is_rejected_without_extracting_or_deleting_it(self):
        archive(self.zip); self.zip.chmod(0o600)
        value = ready_value(self.zip, 'https://allowed.example')
        other = self.root / 'replacement.zip'
        archive(other, content=b'foreign'); other.chmod(0o600)
        replacement = other.read_bytes()
        actual_restore = helper.restore
        def swap_then_restore(source, destination, expected, check_source):
            os.replace(other, self.zip)
            return actual_restore(source, destination, expected, check_source)
        with patch.object(helper, 'restore', side_effect=swap_then_restore):
            with self.assertRaises(helper.TransferError):
                helper.download_and_restore(value, 'https://allowed.example', self.zip, self.target)
        self.assertFalse(self.target.exists())
        self.assertEqual(self.zip.read_bytes(), replacement)

    def test_in_place_change_during_extraction_is_rejected_before_commit(self):
        archive(self.zip); self.zip.chmod(0o600)
        value = ready_value(self.zip, 'https://allowed.example')
        actual_restore = helper.restore
        def change_during_restore(source, destination, expected, check_source):
            calls = 0
            def checked():
                nonlocal calls
                calls += 1
                if calls == 2:
                    os.pwrite(source.fileno(), b'X', 0)
                check_source()
            return actual_restore(source, destination, expected, checked)
        with patch.object(helper, 'restore', side_effect=change_during_restore):
            with self.assertRaises(helper.TransferError):
                helper.download_and_restore(value, 'https://allowed.example', self.zip, self.target)
        self.assertFalse(self.target.exists())


if __name__ == '__main__':
    unittest.main()
