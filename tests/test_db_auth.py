import json
import time

import pytest

from albumsbot.web.auth import ExpiredInitData, InvalidInitData, sign_init_data, validate_init_data

from .conftest import TOKEN, USER_ID


async def test_catalog_queries(db, catalog):
    artists = await db.list_artists()
    assert artists[0]["album_count"] == 2
    albums = await db.list_albums(catalog["artist"])
    assert [a["title"] for a in albums] == ["First Album", "Second"]  # dated albums first
    songs = await db.list_songs(catalog["album"])
    assert [s["track_no"] for s in songs] == list(range(1, 13))
    res = await db.search("song 1")
    assert {s["title"] for s in res["songs"]} == {"Song 1", "Song 10", "Song 11", "Song 12"}


async def test_cascade_delete(db, catalog):
    await db.delete_artist(catalog["artist"])
    assert await db.list_songs(catalog["album"]) == []
    assert await db.get_album(catalog["album"]) is None


async def test_stats(db, catalog):
    await db.touch_user(USER_ID, "u", "User", None, "en")
    songs = await db.list_songs(catalog["album"])
    await db.log_downloads(USER_ID, songs[:3], source="bot", kind="album")
    await db.log_downloads(USER_ID, songs[:1], source="webapp", kind="song")
    s = await db.stats()
    assert s["users"]["total"] == 1
    assert s["downloads"]["total"] == 4
    assert s["downloads"]["via_webapp"] == 1
    assert s["top_songs"][0]["title"] == "Song 1" and s["top_songs"][0]["downloads"] == 2
    assert s["top_albums"][0]["downloads"] == 4
    assert s["daily"][0]["downloads"] == 4


def _init(user_id=USER_ID, auth_date=None, token=TOKEN):
    return sign_init_data({"auth_date": str(auth_date or int(time.time())),
                           "user": json.dumps({"id": user_id, "first_name": "A"}),
                           "query_id": "AAA"}, token)


def test_init_data_valid():
    assert validate_init_data(_init(), TOKEN, 3600)["id"] == USER_ID


@pytest.mark.parametrize("data", [
    "", "user=%7B%7D&auth_date=1",  # missing hash
])
def test_init_data_missing(data):
    with pytest.raises(InvalidInitData):
        validate_init_data(data, TOKEN, 3600)


def test_init_data_wrong_token_or_tampered():
    with pytest.raises(InvalidInitData):
        validate_init_data(_init(token="999:other"), TOKEN, 3600)
    tampered = _init().replace("query_id=AAA", "query_id=BBB")
    with pytest.raises(InvalidInitData):
        validate_init_data(tampered, TOKEN, 3600)


def test_init_data_expired():
    with pytest.raises(InvalidInitData):
        validate_init_data(_init(auth_date=int(time.time()) - 2 * 86400), TOKEN, 3600)


def test_init_data_expiry_is_configurable():
    old = _init(auth_date=int(time.time()) - 7200)
    with pytest.raises(ExpiredInitData):
        validate_init_data(old, TOKEN, 3600)
    assert validate_init_data(old, TOKEN, 3 * 3600)["id"] == USER_ID
    with pytest.raises(InvalidInitData):
        validate_init_data(old, TOKEN, 0)  # expiry can't be switched off


def test_init_data_from_the_future_rejected():
    with pytest.raises(InvalidInitData, match="future"):
        validate_init_data(_init(auth_date=int(time.time()) + 3600), TOKEN, 3600)


def test_init_data_duplicate_field_rejected():
    data = _init() + "&user=" + "%7B%22id%22%3A1%7D"
    with pytest.raises(InvalidInitData, match="duplicate"):
        validate_init_data(data, TOKEN, 3600)


def test_init_data_bad_user_id_rejected():
    data = sign_init_data({"auth_date": str(int(time.time())), "user": json.dumps({"id": "1"})}, TOKEN)
    with pytest.raises(InvalidInitData):
        validate_init_data(data, TOKEN, 3600)
