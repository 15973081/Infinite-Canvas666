import pytest

from app.services.media import volcengine_public_asset_url
from app.storage import media


@pytest.mark.parametrize("host", ["localhost", "127.0.0.1", "10.1.2.3", "192.168.1.7", "[::1]"])
def test_avatar_refuses_local_url(host):
    assert "公网隧道" in volcengine_public_asset_url(f"http://{host}/image.png")


def test_signed_avatar_prefers_media_tunnel(monkeypatch):
    asset = {"id": "asset", "object_version_id": "rev", "workspace_id": "default"}
    monkeypatch.setattr(media, "media_backend", lambda: "filesystem")
    monkeypatch.setattr(media, "signature", lambda *args: "test-signature")
    monkeypatch.setenv("PUBLIC_BASE_URL", "http://127.0.0.1:18768")
    monkeypatch.setenv("PUBLIC_MEDIA_BASE_URL", "https://media.example.com")
    url = media.browser_url(asset, provider=True)
    assert url.startswith("https://media.example.com/api/media/asset/signed?")
    assert volcengine_public_asset_url(url) == url


def test_local_signed_asset_rejected_before_registration(monkeypatch):
    from app.services import media as service
    monkeypatch.setattr(service, "local_asset_public_url", lambda path: "http://127.0.0.1:18768/api/media/test/signed")
    assert "公网隧道" in service.volcengine_public_asset_url("/assets/cloud/test/person.png")


def test_planner_accepts_ordered_person_reference_slots():
    from app.services.canvas_agent import REGISTRY
    args = REGISTRY["update_node"][1].model_validate({
        "node_id": "shot", "reference_slots": [{"slot": "@图片2", "source_id": "person", "person": True}],
        "params": {"generate_audio": True},
    })
    assert args.reference_slots[0].person and args.params.generate_audio

def test_durable_vision_resolves_member_media_to_pixels(monkeypatch):
    from app.services import media
    monkeypatch.setattr(media, "postgres_enabled", lambda: True)
    monkeypatch.setattr(media, "bucket_reference_url", lambda *args, **kwargs: "")
    monkeypatch.setattr(media, "reference_to_data_url", lambda ref, max_size: "data:image/jpeg;base64,test")
    assert media.media_reference_to_url("/api/media/test/content", 1024).startswith("data:image/jpeg;")
