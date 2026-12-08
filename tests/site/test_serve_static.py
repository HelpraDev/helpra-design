import json
import runpy
import unittest
from pathlib import Path


server = runpy.run_path(str(Path(__file__).with_name("serve-static.py")))
validate = server["validate_deployment_headers"]
security_fields = "\n".join(f"{name} {json.dumps(value)}" for name, value in server["HEADERS"].items())
security_block = f"header {{\n{security_fields}\n}}"


class DeploymentHeadersTest(unittest.TestCase):
    def test_accepts_mirrored_headers_and_scoped_cache_control(self):
        validate(f'design.helpra.app {{\n{security_block}\nheader @html Cache-Control "max-age=300"\n}}')

    def test_rejects_scoped_mutations_outside_the_mirror(self):
        for override in (
            'header /landing.html >Content-Security-Policy "script-src none"',
            'header @landing +x-frame-options DENY',
            'header /preview.html -X-Content-Type-Options',
            'header -Content-Security-*',
            'header /landing.html {\n-Referrer-Policy\n}',
            'route /landing.html {\nheader ?Permissions-Policy "camera=*"\n}',
            '"header" /landing.html -X-Frame-Options',
        ):
            with self.subTest(override=override), self.assertRaisesRegex(RuntimeError, "Unsupported Caddy header directive"):
                validate(f"design.helpra.app {{\n{security_block}\n{override}\n}}")

    def test_rejects_a_mirror_scoped_to_one_route(self):
        with self.assertRaisesRegex(RuntimeError, "Unsupported Caddy header directive"):
            validate(f"design.helpra.app {{\nroute /landing.html {{\n{security_block}\n}}\n}}")

    def test_rejects_duplicate_fields_in_the_mirror(self):
        with self.assertRaisesRegex(RuntimeError, "Unexpected deployment header"):
            validate(f"design.helpra.app {{\nheader {{\n{security_fields}\nX-Frame-Options DENY\n}}\n}}")


if __name__ == "__main__":
    unittest.main()
