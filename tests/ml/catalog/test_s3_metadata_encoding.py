"""S3 discovery identity regressions using the pinned SDK and loopback TLS."""

from dataclasses import asdict, replace
from urllib.parse import parse_qs, quote, quote_plus, urlsplit
from xml.etree.ElementTree import Element, SubElement, tostring

import pytest
from fastapi.testclient import TestClient

from bootstrap.catalog_wiring import build_native_catalog, parse_s3_discovery_connections
from bootstrap.ml_api import create_app
from src.domain.catalog.models import DiscoveryFailed
from src.domain.catalog.native import ObjectLookupQuery, ObjectQuery, ObjectSearchQuery
from src.domain.ml import SchemaMismatch
from src.infrastructure.catalog.native_runtime import NativeRuntime
from src.infrastructure.catalog.s3_metadata import (
    S3MetadataProvider,
    S3ResponseKeyEncoding,
    _decode_identity,
    _listing,
)
from tests.ml.catalog.test_native_discovery import grants
from tests.ml.catalog.test_s3_object_verification import ACTOR, AUTH
from tests.ml.ingestion.multi_source_fixture import write_private_json
from tests.ml.ingestion.s3 import conftest as s3_fixtures
from tests.ml.ingestion.s3 import test_s3_protocol
from tests.ml.ingestion.s3.test_s3_protocol import listen, respond
from tests.ml.test_api import Identity

connection = s3_fixtures.connection
tls_material = test_s3_protocol.tls_material
BUCKET = "synthetic-fixture"
DIRECTORY = "equipment/"
STRICT = S3ResponseKeyEncoding.STRICT_PERCENT
FORM = S3ResponseKeyEncoding.FORM_URLENCODED
OPAQUE_ETAG = '"v1+%2B%20"'
TOKEN = "page +%2B%20"


@pytest.mark.parametrize("with_plus_key", [False, True])
def test_strict_browse_rejects_ambiguous_form_style_listing(
    tls_material, connection, with_plus_key
):
    def reply(handler, state):
        extra = (
            b"<Contents><Key>equipment/trace%2Bfile.parquet</Key><Size>20</Size></Contents>"
            if with_plus_key
            else b""
        )
        xml = (
            b"<ListBucketResult><EncodingType>url</EncodingType><IsTruncated>false</IsTruncated>"
            b"<Contents><Key>equipment/trace+file.parquet</Key><Size>10</Size></Contents>"
            + extra
            + b"</ListBucketResult>"
        )
        respond(handler, length=len(xml), body=xml, Content_Type="application/xml")

    with listen(tls_material, reply) as (url, observed):
        config = replace(connection, endpoint_url=url, ca_file=tls_material[0])
        provider = S3MetadataProvider({config.reference: config}, NativeRuntime(timeout=7))
        try:
            page = provider.fetch(
                config.reference, ObjectQuery(BUCKET, DIRECTORY), None, lambda: False
            )
        except DiscoveryFailed:
            assert len(observed.requests) == 1
        else:
            pytest.fail(
                f"Ambiguous Browse returned {[(item.key, item.size) for item in page.objects]}"
            )


@pytest.mark.parametrize(
    "query",
    [
        ObjectLookupQuery(BUCKET, DIRECTORY + "trace file.parquet"),
        ObjectSearchQuery(BUCKET, DIRECTORY, "trace"),
    ],
)
def test_strict_lookup_and_search_reject_form_style_listing(tls_material, connection, query):
    def reply(handler, state):
        xml = (
            b"<ListBucketResult><EncodingType>url</EncodingType><IsTruncated>false</IsTruncated>"
            b"<Contents><Key>equipment/trace+file.parquet</Key><Size>10</Size></Contents>"
            b"</ListBucketResult>"
        )
        respond(handler, length=len(xml), body=xml, Content_Type="application/xml")

    with listen(tls_material, reply) as (url, observed):
        config = replace(connection, endpoint_url=url, ca_file=tls_material[0])
        provider = S3MetadataProvider({config.reference: config}, NativeRuntime(timeout=7))
        with pytest.raises(DiscoveryFailed) as failure:
            provider.fetch(config.reference, query, None, lambda: False)
        assert "trace+file" not in str(failure.value)
        assert len(observed.requests) == 1


@pytest.mark.parametrize("mode", [STRICT, FORM])
@pytest.mark.parametrize(
    "encoded,decoded",
    [
        ("trace_file", "trace_file"),
        ("trace%20file", "trace file"),
        ("trace%2Bfile", "trace+file"),
        ("trace%252Ffile", "trace%2Ffile"),
        ("trace%252Bfile", "trace%2Bfile"),
        ("trace%2520file", "trace%20file"),
        ("trace%25file", "trace%file"),
        ("%EF%BF%BD", "�"),
        ("%E6%B8%AC%E8%A9%A6%20e%CC%81%2B%252F%20", "測試 é+%2F "),
        ("%20key%20", " key "),
        ("é" * 512, "é" * 512),
    ],
)
def test_decode_identity_exactly_once(mode, encoded, decoded):
    assert _decode_identity(encoded, mode) == decoded


@pytest.mark.parametrize("mode", [STRICT, FORM])
@pytest.mark.parametrize(
    "encoded",
    [
        "trace%ZZfile",
        "trace%",
        "trace%2",
        "trace%FFfile",
        "%C0%AF",
        "%00",
        "%1F",
        "%7F",
        "",
        quote("é" * 513),
    ],
)
def test_decoder_rejects_invalid_identity(mode, encoded):
    with pytest.raises((ValueError, SchemaMismatch)):
        _decode_identity(encoded, mode)


def test_form_decodes_bare_plus_before_percent_decoding():
    with pytest.raises(ValueError):
        _decode_identity("trace+file", STRICT)
    assert _decode_identity("trace+file", FORM) == "trace file"
    assert _decode_identity("trace+%2B+file", FORM) == "trace + file"


@pytest.mark.parametrize("mode", [STRICT, FORM])
@pytest.mark.parametrize(
    "patch",
    [
        {"EncodingType": None},
        {"EncodingType": "unknown"},
        {"Name": "foreign"},
        {"Prefix": "foreign%2F"},
        {"Delimiter": "%252F"},
        {"Contents": [{"Key": "equipment/key%FF", "Size": 1}]},
        {"CommonPrefixes": [{"Prefix": "equipment/invalid%/"}]},
        {"IsTruncated": True},
        {"NextContinuationToken": TOKEN},
    ],
)
def test_response_evidence_rejected_for_every_operation(mode, patch):
    for query in (
        ObjectQuery(BUCKET, DIRECTORY),
        ObjectLookupQuery(BUCKET, DIRECTORY + "trace"),
        ObjectSearchQuery(BUCKET, DIRECTORY, "trace"),
    ):
        data = {"EncodingType": "url", "IsTruncated": False} | patch
        with pytest.raises((ValueError, SchemaMismatch)):
            _listing(data, query, mode)


@pytest.mark.parametrize("mode", [STRICT, FORM])
def test_duplicate_decoded_browse_and_search_evidence_fails_closed(mode):
    data = {
        "EncodingType": "url",
        "IsTruncated": False,
        "Contents": [{"Key": "equipment/trace%2Bfile", "Size": size} for size in (10, 20)],
    }
    for query in (ObjectQuery(BUCKET, DIRECTORY), ObjectSearchQuery(BUCKET, DIRECTORY, "trace")):
        with pytest.raises(ValueError):
            _listing(data, query, mode)


def enroll_s3(monkeypatch, tmp_path, config, mode):
    connections, policy = tmp_path / "connections.json", tmp_path / "policy.json"
    fields = {
        "endpoint_url": config.endpoint_url,
        "region": config.region,
        "addressing_style": config.addressing_style,
        "principal": config.principal,
        "access_key_id_file": str(config.access_key_id_file),
        "secret_access_key_file": str(config.secret_access_key_file),
        "session_token_file": str(config.session_token_file),
        "ca_file": str(config.ca_file),
    }
    opposite = STRICT if mode == FORM else FORM
    write_private_json(
        connections,
        {
            "contract": "s3-discovery-connections-v1",
            "connections": {
                "shared": fields | {"response_key_encoding": mode},
                "other": fields | {"response_key_encoding": opposite},
            },
        },
    )
    monkeypatch.setenv("ML_CATALOG_S3_ENABLED", "true")
    monkeypatch.setenv("ML_CATALOG_S3_CONNECTIONS_FILE", str(connections))
    monkeypatch.setenv("ML_CATALOG_S3_POLICY_FILE", str(policy))
    return policy


@pytest.mark.parametrize(
    "options,expected",
    [
        ({}, STRICT),
        ({"response_key_encoding": "strict_percent"}, STRICT),
        ({"response_key_encoding": "form_urlencoded"}, FORM),
        ({"response_key_encoding": "unsupported"}, None),
        ({"response_key_encoding": None}, None),
        ({"response_key_encoding": True}, None),
        ({"response_key_encoding": 1}, None),
        ({"response_key_encoding": []}, None),
        ({"response_key_encoding": {}}, None),
        ({"future_option": "form_urlencoded"}, None),
    ],
)
def test_discovery_enrollment_parses_only_supported_encoding_modes(connection, options, expected):
    fields = {
        k: str(v) if k.endswith("_file") and v is not None else v
        for k, v in asdict(connection).items()
        if k != "reference"
    }
    raw = {
        "contract": "s3-discovery-connections-v1",
        "connections": {connection.reference: fields | options},
    }
    if expected is None:
        with pytest.raises((ValueError, TypeError)):
            parse_s3_discovery_connections(raw)
    else:
        connections, modes = parse_s3_discovery_connections(raw)
        assert connections == {connection.reference: connection}
        assert modes[connection.reference] is expected
        assert "response_key_encoding" not in asdict(connections[connection.reference])


@pytest.mark.parametrize("mode", [STRICT, FORM])
def test_browse_lookup_search_roundtrip_on_pinned_tls_wire(
    components, tmp_path, monkeypatch, tls_material, connection, mode
):
    encode = quote_plus if mode == FORM else quote
    directory = "equipment/"
    private_directory = "site A+/"
    marker = directory + "folder marker/"
    virtual = directory + "folder+virtual/"
    keys = [
        directory + f"trace{part}file.parquet" for part in (" ", "+", "%2B", "%20", "%2F", "%25")
    ] + [
        directory + "測試資料.parquet",
        directory + "測試 資料+.parquet",
        marker,
        private_directory + "sample+.parquet",
    ]
    records = {key: i for i, key in enumerate(keys, 1)}

    def reply(handler, state):
        params = parse_qs(urlsplit(handler.path).query, keep_blank_values=True)
        query_prefix = params["prefix"][0]
        limit = int(params["max-keys"][0])
        assert params["encoding-type"] == ["url"] and params["delimiter"] == ["/"]
        candidates = [(key, False) for key in records if key.startswith(query_prefix)]
        if virtual.startswith(query_prefix):
            candidates.append((virtual, True))
        token = params.get("continuation-token")
        offset = 0
        if token is not None:
            assert token == [TOKEN + str(limit)]
            offset = limit
            candidates = candidates[offset:]
        page = Element("ListBucketResult")
        SubElement(page, "Name").text = BUCKET
        SubElement(page, "EncodingType").text = "url"
        SubElement(page, "Prefix").text = encode(query_prefix, safe="/")
        SubElement(page, "Delimiter").text = "%2F"
        more = len(candidates) > limit
        SubElement(page, "IsTruncated").text = "true" if more else "false"
        if more:
            SubElement(page, "NextContinuationToken").text = TOKEN + str(offset + limit)
        for key, is_virtual in candidates[:limit]:
            if is_virtual:
                SubElement(SubElement(page, "CommonPrefixes"), "Prefix").text = encode(
                    key, safe="/"
                )
            else:
                item = SubElement(page, "Contents")
                SubElement(item, "Key").text = encode(key, safe="/")
                SubElement(item, "Size").text = str(records[key])
                SubElement(item, "ETag").text = OPAQUE_ETAG
        xml = tostring(page)
        respond(handler, length=len(xml), body=xml, Content_Type="application/xml")

    with listen(tls_material, reply) as (url, observed):
        config = replace(connection, endpoint_url=url, ca_file=tls_material[0])
        policy = enroll_s3(monkeypatch, tmp_path, config, mode)
        scopes = tuple(
            {"bucket": BUCKET, "prefix": prefix, "operations": ["list"]}
            for prefix in (directory, private_directory)
        )
        policy_data = grants("s3", *scopes)
        policy_data["grants"].extend(grants("s3", *scopes, connection="other")["grants"])
        write_private_json(policy, policy_data)
        catalog = build_native_catalog()
        with TestClient(
            create_app(
                services=components.services, identity=Identity(ACTOR), native_catalog=catalog
            )
        ) as http:
            root = "/api/v1/catalog/native/s3/shared"

            def get(operation, **params):
                response = http.get(
                    f"{root}/{operation}", params={"bucket": BUCKET, **params}, headers=AUTH
                )
                assert response.status_code == 200, response.text
                return response.json()

            browse = get("objects", prefix=directory)
            assert browse["prefixes"] == [virtual]
            assert {item["key"]: item["size"] for item in browse["objects"]} == {
                key: size for key, size in records.items() if key.startswith(directory)
            }
            for item in browse["objects"] + get("objects", prefix=private_directory)["objects"]:
                key = item["key"]
                parent = directory if key.startswith(directory) else private_directory
                name = key[len(parent) :].removesuffix("/")
                exact = get("object", key=key)
                assert exact["status"] == "found" and exact["item"] == item
                search = get("objects/search", prefix=parent, name_prefix=name)
                assert search["objects"] == [item]
                assert item["etag"] == OPAQUE_ETAG
            missing = get("object", key=virtual)
            assert missing["status"] == "inconclusive" and missing["item"] is None
            before = len(observed.requests)
            for operation, params in (
                ("objects", {"prefix": "site+A+/"}),
                ("object", {"key": "site+A+/sample+.parquet"}),
                ("objects/search", {"prefix": "site+A+/", "name_prefix": "sample"}),
            ):
                denied = http.get(
                    f"{root}/{operation}", headers=AUTH, params={"bucket": BUCKET, **params}
                )
                assert denied.status_code == 403
            assert len(observed.requests) == before

            for operation, params in (
                ("objects", {}),
                ("objects/search", {"name_prefix": "trace"}),
            ):
                first = get(operation, prefix=directory, limit=2, **params)
                cursor = first["next_cursor"]
                assert len(cursor) == 43 and TOKEN not in str(first)
                before = len(observed.requests)
                alternate = root.replace("/shared", "/other")
                rejected = http.get(
                    f"{alternate}/{operation}",
                    headers=AUTH,
                    params={
                        "bucket": BUCKET,
                        "prefix": directory,
                        "limit": 2,
                        "cursor": cursor,
                        **params,
                    },
                )
                assert rejected.status_code == 422
                assert len(observed.requests) == before
                if operation == "objects":
                    cross = http.get(
                        f"{root}/objects/search",
                        headers=AUTH,
                        params={
                            "bucket": BUCKET,
                            "prefix": directory,
                            "name_prefix": "trace",
                            "limit": 2,
                            "cursor": cursor,
                        },
                    )
                    assert cross.status_code == 422 and len(observed.requests) == before
                second = get(operation, prefix=directory, limit=2, cursor=cursor, **params)
                assert [item["key"] for item in second["objects"]] == keys[2:4]
                assert TOKEN not in str(second)
                query = parse_qs(urlsplit(observed.requests[-1][1]).query)
                assert query["continuation-token"] == [TOKEN + "2"]
