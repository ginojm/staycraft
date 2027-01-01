import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / 'payout-verification-policy.py'
spec = importlib.util.spec_from_file_location('payout_policy', SOURCE)
policy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(policy)


class PayoutDeploymentPolicyTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.production = self.root / 'production'
        self.production.mkdir()
        self.env = self.production / '.env'
        self.original = 'APP_ENV=production\nSTRIPE_MODE=live\nENABLE_STRIPE_PAYMENTS=true\nSMTP_PASSWORD="test-only-secret # preserved"\nJWT_SECRET=test-only-value\nENABLE_PAYOUTS=false\n'
        self.env.write_text(self.original, encoding='utf-8')
        (self.production / 'compose.yml').write_text('services:\n  app:\n    image: test-only\n    environment:\n      ENABLE_PAYOUTS: "false"\n', encoding='utf-8')
        self.policy = self.root / 'persistent-policy.env'
        self.write_policy()

    def write_policy(self, **changes):
        self.policy.write_text('\n'.join(key + '=' + value for key, value in {**policy.DEFAULTS, **changes}.items()) + '\n', encoding='utf-8')

    def enable(self):
        self.write_policy(ENABLE_PAYOUT_TEST='true', PAYOUT_TEST_OWN_FUNDS_APPROVED='true', PAYOUT_TEST_BUDGET_CENTS='200', PAYOUT_TEST_MAX_FEE_CENTS='5', PAYOUT_TEST_APPROVER_IDS='00000000-0000-4000-8000-000000000001')

    def test_initialization_never_activates_or_overwrites(self):
        destination = self.root / 'new-policy.env'
        self.assertEqual(policy.main(['init', '--policy', str(destination)]), 0)
        self.assertEqual(policy.read_policy(destination), policy.DEFAULTS)
        with self.assertRaises(FileExistsError):
            policy.main(['init', '--policy', str(destination)])
        self.assertEqual(policy.read_policy(destination)['ENABLE_PAYOUT_TEST'], 'false')

    def test_invalid_or_incomplete_policies_fail_closed(self):
        for changes in [{'ENABLE_PAYOUTS': 'true'}, {'ENABLE_PAYOUT_TEST': 'true'}, {'PAYOUT_TEST_BUDGET_CENTS': '-1'}, {'PAYOUT_TEST_MAX_FEE_CENTS': '1.5'}, {'PAYOUT_TEST_MAX_FEE_CENTS': '9007199254740992'}, {'PAYOUT_TEST_APPROVER_IDS': 'someone@example.invalid'}, {'ENABLE_PAYOUT_TEST': '$(touch bad)'}, {'PAYOUT_TEST_FUNDING_ACCOUNT': '${JWT_SECRET}'}]:
            self.write_policy(**changes)
            with self.assertRaises(ValueError):
                policy.apply_policy(self.production, self.policy)
            self.assertEqual(self.env.read_text(encoding='utf-8'), self.original)

    def test_active_policy_survives_env_regeneration_and_is_idempotent(self):
        self.enable()
        selected, override = policy.apply_policy(self.production, self.policy)
        first = self.env.read_text(encoding='utf-8')
        self.assertIn('SMTP_PASSWORD="test-only-secret # preserved"', first)
        self.assertIn('JWT_SECRET=test-only-value', first)
        self.assertEqual(policy.assignments(first)['ENABLE_PAYOUTS'], 'false')
        self.assertEqual(policy.assignments(first)['ENABLE_PAYOUT_TEST'], 'true')
        policy.apply_policy(self.production, self.policy)
        self.assertEqual(self.env.read_text(encoding='utf-8'), first)
        self.env.write_text(self.original + 'ENABLE_PAYOUT_TEST=false\n', encoding='utf-8')
        restored, _ = policy.apply_policy(self.production, self.policy)
        self.assertEqual(restored, selected)
        self.assertEqual(self.env.read_text(encoding='utf-8'), first)
        self.assertIn('ENABLE_PAYOUTS: "false"', override.read_text(encoding='utf-8'))
        self.assertEqual(policy.main(['check', '--directory', str(self.production), '--policy', str(self.policy)]), 0)

    def test_production_activation_does_not_spill_into_staging(self):
        self.enable()
        policy.apply_policy(self.production, self.policy)
        self.env.write_text(self.env.read_text(encoding='utf-8').replace('APP_ENV=production', 'APP_ENV=staging').replace('STRIPE_MODE=live', 'STRIPE_MODE=test'), encoding='utf-8')
        before = self.env.read_text(encoding='utf-8')
        with self.assertRaises(ValueError):
            policy.apply_policy(self.production, self.policy)
        self.assertEqual(self.env.read_text(encoding='utf-8'), before)
        with self.assertRaises(ValueError):
            policy.main(['check', '--directory', str(self.production), '--policy', str(self.policy)])

    def test_missing_policy_never_resets_a_live_configuration(self):
        self.policy.unlink()
        with self.assertRaises(FileNotFoundError):
            policy.apply_policy(self.production, self.policy)
        self.assertEqual(self.env.read_text(encoding='utf-8'), self.original)

    def test_compose_override_is_last_and_secrets_are_not_arguments(self):
        override = self.production / 'compose.payout-verification.yml'
        command = policy.compose_arguments(self.production, override, ['-f', '/custom/compose.yml', '--project-name', 'staycraft', 'up', '-d', 'app'])
        self.assertLess(command.index('/custom/compose.yml'), command.index(str(override)))
        self.assertLess(command.index(str(override)), command.index('up'))
        self.assertNotIn('test-only-secret', ' '.join(command))
        for arguments in [[], ['--unknown', 'up'], ['not-a-command']]:
            with self.assertRaises(ValueError):
                policy.compose_arguments(self.production, override, arguments)

    def test_wrapper_only_invokes_requested_compose_not_financial_requests(self):
        with patch.dict(os.environ, {'ENABLE_PAYOUTS': 'true', 'ENABLE_PAYOUT_TEST': 'true'}):
            with patch.object(policy.subprocess, 'run', return_value=subprocess.CompletedProcess([], 0)) as run:
                self.assertEqual(policy.main(['compose', '--directory', str(self.production), '--policy', str(self.policy), '--', 'config', '--quiet']), 0)
                run.assert_called_once()
                command = run.call_args.args[0]
                self.assertEqual(command[:2], ['docker', 'compose'])
                self.assertEqual(command[-2:], ['config', '--quiet'])
                self.assertEqual(run.call_args.kwargs['env']['ENABLE_PAYOUTS'], 'false')
                self.assertEqual(run.call_args.kwargs['env']['ENABLE_PAYOUT_TEST'], 'false')

    def test_release_hook_has_dry_run_backup_and_keeps_ordinary_payout_guard(self):
        release = self.root / 'release'
        original = '#!/bin/bash\nset -euo pipefail\nENABLE_PAYOUTS=false\ndocker compose -f "$COMPOSE" pull\n  docker compose -f "$COMPOSE" up -d app\n'
        release.write_text(original, encoding='utf-8')
        release.chmod(0o750)
        self.assertEqual(policy.install_hook(release, self.production, self.policy, SOURCE), 2)
        self.assertEqual(release.read_text(encoding='utf-8'), original)
        self.assertEqual(policy.install_hook(release, self.production, self.policy, SOURCE, apply=True), 2)
        updated = release.read_text(encoding='utf-8')
        self.assertIn('ENABLE_PAYOUTS=false', updated)
        self.assertIn('staycraft_payout_compose -f "$COMPOSE" up -d app', updated)
        backups = list(self.root.glob('release.backup-*'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_text(encoding='utf-8'), original)
        with self.assertRaises(ValueError):
            policy.install_hook(release, self.production, self.policy, SOURCE, apply=True)

    def test_unknown_release_syntax_is_not_patched(self):
        release = self.root / 'release'
        for original in ['#!/bin/bash\nCOMPOSE=(docker compose)\n"${COMPOSE[@]}" up\n', '#!/bin/bash\nif true; then docker compose up; fi\n', '#!/bin/bash\ndocker compose pull\nif true; then docker compose up; fi\n']:
            release.write_text(original, encoding='utf-8')
            with self.assertRaises(ValueError):
                policy.install_hook(release, self.production, self.policy, SOURCE, apply=True)
            self.assertEqual(release.read_text(encoding='utf-8'), original)

    def test_unexpected_and_duplicate_policy_keys_are_rejected(self):
        for content in ['STRIPE_SECRET_KEY=test-only\n', 'ENABLE_PAYOUT_TEST=false\nENABLE_PAYOUT_TEST=true\n']:
            self.policy.write_text(content, encoding='utf-8')
            with self.assertRaises(ValueError):
                policy.read_policy(self.policy)


if __name__ == '__main__':
    unittest.main()
