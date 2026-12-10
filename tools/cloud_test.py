"""Run integration tests in a disposable schema and private object directory.

Install the browser fixtures with npm ci --prefix tests and use local Chrome.
Restore tests require pg_dump, pg_restore and psql on PATH or in the local
PostgreSQL runtime installed by tools/cloud_local.py.
"""
import os
from pathlib import Path
import sys
import tempfile
import uuid
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def test_database_url(source):
    from psycopg.conninfo import conninfo_to_dict, make_conninfo
    config = conninfo_to_dict(source)
    if config.get("host") not in {"127.0.0.1", "localhost", "::1"} or config.get("service"):
        raise ValueError("Local acceptance requires an explicit loopback PostgreSQL host")
    if config.get("hostaddr") and config["hostaddr"] not in {"127.0.0.1", "::1"}:
        raise ValueError("Local acceptance requires a loopback PostgreSQL hostaddr")
    return make_conninfo(source, dbname="canvas_cloud_test")


def main(argv=None):
    from app.storage import database
    from app.storage.settings import load_storage_env, validate
    from psycopg import sql
    from psycopg.conninfo import conninfo_to_dict
    with patch.dict(os.environ), tempfile.TemporaryDirectory(prefix="cloud-integration-") as directory:
        os.environ.setdefault("STORAGE_ENV_FILE", str(ROOT / ".local/cloud/storage.env"))
        load_storage_env()
        source = os.getenv("DATABASE_URL")
        if not source:
            raise ValueError("Run tools/cloud_local.py init before local acceptance")
        target = test_database_url(source)
        schema = "cloud_test_" + uuid.uuid4().hex
        os.environ["DATABASE_URL"] = target
        os.environ["DATABASE_SCHEMA"] = schema
        os.environ["DATABASE_BACKEND"] = "postgres"
        os.environ["CLOUD_EMBEDDED_WORKER"] = "false"
        os.environ["CLOUD_INTEGRATION_TEST"] = "1"
        os.environ["ACCOUNT_BILLING_INTEGRATION"] = "1"
        os.environ["CANVAS_ASSET_GROUP_INTEGRATION"] = "1"
        from cryptography.fernet import Fernet
        os.environ["PROVIDER_SECRET_KEY"] = Fernet.generate_key().decode("ascii")
        os.environ["APP_RUNTIME_DIR"] = str(Path(directory) / "runtime")
        os.environ["AUTH_DB_PATH"] = str(Path(directory) / "auth.sqlite3")
        os.environ["OBJECT_STORE_ROOT"] = str(Path(directory) / "objects")
        os.environ["DELETION_LEDGER_ROOT"] = str(Path(directory) / "deletion-ledger")
        os.environ["MEDIA_TEMP_DIR"] = str(Path(directory) / "tmp")
        os.environ["MEDIA_BACKEND"] = "filesystem"
        os.environ["CLOUD_ACCESS_USER"] = "canvas-test"
        os.environ["CLOUD_ACCESS_PASSWORD"] = uuid.uuid4().hex
        os.environ["MEDIA_SIGNING_KEY"] = uuid.uuid4().hex
        os.environ["PUBLIC_BASE_URL"] = "http://testserver"
        validate()
        database.close()
        try:
            database.migrate()
            import pytest
            suites = ["test_cloud_upload_cleanup.py", "test_cloud_asset_purge.py", "test_cloud_storage.py", "test_cloud_uploads.py", "test_cloud_finalization.py",
                      "test_cloud_task_requests.py", "test_cloud_paging.py", "test_cloud_members.py",
                      "test_cloud_workspaces.py", "test_cloud_member_gateway.py", "test_cloud_management.py",
                      "test_cloud_maintenance_control.py", "test_cloud_canvas_leases.py", "test_cloud_draft_copies.py", "test_cloud_page_reports.py", "test_cloud_managed_providers.py", "test_cloud_provider_probes.py", "test_cloud_provider_diagnostics.py", "test_cloud_retired_integrations.py", "test_cloud_provider_imports.py", "test_cloud_task_reviews.py", "test_cloud_backup_control.py", "test_cloud_workbench_management.py", "test_cloud_maintenance_readiness.py", "test_cloud_maintenance_recovery.py", "test_cloud_database_restore.py", "test_cloud_member_presence.py", "test_cloud_canvas_subscriptions.py", "test_cloud_canvas_occupancy.py", "test_cloud_provider_presets.py", "test_cloud_canvas_task_results.py", "test_cloud_task_canvas_bindings.py", "test_cloud_management_overview.py", "test_cloud_llm_tasks.py", "test_cloud_image_receipts.py"]
            suites.extend(["test_account_billing.py", "test_canvas_asset_groups.py", "test_cloud_workbench_performance.py"])
            suites.append("test_cloud_workspace_storage.py")
            suites.extend(["test_cloud_canvas_asset_page.py", "test_cloud_canvas_covers.py",
                           "test_cloud_generation_outputs.py", "test_cloud_seedance_drafts.py"])
            suites.append("test_cloud_chat.py")
            suites.append("test_cloud_chat_attachments.py")
            suites.append("test_cloud_account_data.py")
            suites.append("test_cloud_online_imports.py")
            suites.append("test_cloud_skills.py")
            suites.append("test_cloud_chat_billing.py")
            suites.append("test_cloud_chat_credits.py")
            suites.append("test_cloud_online_inbox.py")
            suites.append("test_cloud_shadoxai_tags.py")
            suites.append("test_cloud_shadoxai_annotation.py")
            suites.append("test_cloud_audio_tasks.py")
            suites.append("test_cloud_audio_voices.py")
            suites.append("test_cloud_audio_voice_design.py")
            suites.append("test_cloud_audio_voice_deletions.py")
            suites.append("test_cloud_audio_voice_clone.py")
            suites.append("test_cloud_canvas_folder_deletion.py")
            suites.append("test_cloud_canvas_directory_placement.py")
            suites.append("test_cloud_shadoxai_segment_reshoot.py")
            suites.append("test_cloud_shadoxai_native_prompt.py")
            suites.append("test_cloud_model_tasks.py")
            suites.append("test_cloud_shadoxai_task_undo.py")
            suites.append("test_cloud_video_analysis.py")
            suites.append("test_cloud_shadoxai_video_parse.py")
            suites.append("test_cloud_shadoxai_storyboard_assets.py")
            suites.append("test_cloud_subject_library.py")
            suites.append("test_cloud_camera_motions.py")
            suites.extend(["test_credit_wallet.py", "test_cloud_credit_wallet.py", "test_cloud_credit_recharges.py", "test_cloud_credit_gifts.py", "test_cloud_account_tasks.py"])
            suites.append("test_cloud_credit_deductions.py")
            suites.append("test_cloud_tenants.py")
            suites.append("test_cloud_credit_policy.py")
            suites.append("test_cloud_credit_consumption.py")
            suites.append("test_cloud_image_credits.py")
            suites.append("test_cloud_media_credits.py")
            suites.append("test_cloud_mediakit_tasks.py")
            return pytest.main([*(str(ROOT / "tests" / name) for name in suites), "-q", *(argv or [])])
        finally:
            try:
                if (database.schema_name() != schema or os.environ["DATABASE_URL"] != target
                        or conninfo_to_dict(target)["dbname"] != "canvas_cloud_test"):
                    raise RuntimeError("Refusing cleanup outside this run's isolated test schema/database")
                with database.connection() as conn:
                    conn.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(schema)))
            finally:
                database.close()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
