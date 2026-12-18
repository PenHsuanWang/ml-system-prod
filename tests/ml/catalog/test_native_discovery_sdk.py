"""Actual pinned SDK calls using synthetic Oracle cursors and S3 TLS wire fixtures."""

import ssl
import time
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import parse_qs, quote, urlencode, urlsplit

import pytest

from src.domain.catalog.models import DiscoveryFailed, DiscoveryTimeout, MetadataQuery
from src.domain.catalog.native import (
    ObjectLookupQuery,
    ObjectQuery,
    ObjectSearchQuery,
    OracleQuery,
    OracleScope,
    listing_prefix,
)
from src.domain.ml import Forbidden, SchemaMismatch
from src.infrastructure.catalog.native_runtime import NativeRuntime
from src.infrastructure.catalog.oracle_metadata import fetch_metadata
from src.infrastructure.catalog.s3_metadata import S3MetadataProvider, _listing, _target
from src.infrastructure.ingestion.adapters.oracle.contract import ConnectionConfig
from tests.ml.ingestion.s3 import conftest as s3_fixtures
from tests.ml.ingestion.s3 import test_s3_protocol as s3_protocol
from tests.ml.ingestion.s3.test_s3_protocol import listen, respond

connection = s3_fixtures.connection
tls_material = s3_protocol.tls_material


@pytest.mark.parametrize(
    "query,rows,error",
    [
        (
            OracleQuery("columns", "LAB", "MEASUREMENTS", 2, 2),
            [("ID", "NUMBER", "N"), ("BINARY", "BLOB", "Y")],
            None,
        ),
        (OracleQuery("table_lookup", "LAB", "MEASUREMENTS", 1), [("LAB", "MEASUREMENTS")], None),
        (
            OracleQuery("table_search", "LAB", limit=1, prefix="MEASURE_"),
            [("LAB", "MEASURE_TRACE"), ("LAB", "MEASURE_TEMP")],
            None,
        ),
        (
            OracleQuery("table_lookup", "LAB", "MEASUREMENTS", 1),
            [("OTHER", "MEASUREMENTS")],
            ValueError,
        ),
        (
            OracleQuery("table_search", "LAB", prefix="MEASURE"),
            [("lab", "MEASUREMENTS")],
            ValueError,
        ),
        (OracleQuery("table_lookup", "LAB", "MEASUREMENTS", 1), [("LAB",)], ValueError),
        (
            OracleQuery("table_lookup", "LAB", "MEASUREMENTS", 1),
            [("LAB", "measured")],
            SchemaMismatch,
        ),
    ],
)
def test_oracle_driver_params_and_binds(monkeypatch, tmp_path, query, rows, error):
    sdk = pytest.importorskip("oracledb")
    password = tmp_path / "metadata-secret"
    password.touch(mode=0o600)
    password.write_text("SYNTHETIC_METADATA_PASSWORD")
    calls = []
    take = query.limit + 1

    class Cursor:
        def execute(self, sql, parameters):
            calls.append((sql, parameters))
            assert self.arraysize == self.prefetchrows == take
            assert 0 < connection.call_timeout <= 3000

        def fetchmany(self, limit):
            assert limit == take
            assert 0 < connection.call_timeout <= 3000
            return rows

        def close(self):
            calls.append("cursor-closed")

    class Connection:
        def cursor(self):
            return Cursor()

        def close(self):
            calls.append("connection-closed")

    connection = Connection()

    def connect(*, user, password, params):
        assert isinstance(params, sdk.ConnectParams)
        assert user == "META_READER" and password == "SYNTHETIC_METADATA_PASSWORD"
        assert params.protocol == "tcps" and params.ssl_server_dn_match and params.retry_count == 0
        assert 0 < params.tcp_connect_timeout <= 3
        assert params.ssl_context.verify_mode == ssl.CERT_REQUIRED
        return connection

    assert sdk.is_thin_mode()
    monkeypatch.setattr(sdk, "connect", connect)
    config = ConnectionConfig("meta", "oracle.example.org", 2484, "APP", "META_READER", password)
    scopes = (OracleScope("LAB", query.table or "MEASURE_TRACE", ("ID", "BINARY")),)
    args = config, query, scopes, time.monotonic() + 3
    if error:
        with pytest.raises(error):
            fetch_metadata(*args)
    else:
        data = fetch_metadata(*args)
        if query.kind == "columns":
            assert (
                data["items"][1]["native_type"] == "BLOB" and data["items"][1]["supported"] is False
            )
        else:
            assert [item["name"] for item in data["items"]] == [row[1] for row in rows]
            assert all(
                item["table_type"] is None and item["data_format"] is None for item in data["items"]
            )
    sql, params = calls[0]
    view = "ALL_TAB_COLUMNS" if query.kind == "columns" else "ALL_TABLES"
    assert f"FROM {view}" in sql and "MEASUREMENTS" not in sql
    assert params["selected_owner"] == "LAB" and params["take"] == take
    if query.table:
        assert params["selected_table"] == query.table
    if query.prefix:
        assert params["prefix"] == query.prefix
    assert calls[1:] == ["cursor-closed", "connection-closed"]


def test_oracle_sdk_rejects_untrusted_tls(tls_material, tmp_path):
    sdk = pytest.importorskip("oracledb")
    password = tmp_path / "metadata-secret"
    password.touch(mode=0o600)
    password.write_text("SYNTHETIC_METADATA_PASSWORD")

    def unexpected(handler, state):
        pytest.fail("TLS listener reached application request handling")

    with listen(tls_material, unexpected) as (url, state):
        config = ConnectionConfig(
            "meta", "127.0.0.1", urlsplit(url).port, "APP", "META_READER", password
        )
        with pytest.raises(sdk.Error) as failure:
            fetch_metadata(
                config,
                OracleQuery("owners"),
                (OracleScope("LAB", "DATA", ("ID",)),),
                time.monotonic() + 3,
            )
        assert "CERTIFICATE_VERIFY_FAILED" in str(failure.value)
        assert not state.requests


@pytest.mark.parametrize("case", ["listing", "redirect", "wrong-ca", "stall"])
def test_s3_sdk_tls_listing_and_signed_scope(tls_material, connection, case, monkeypatch):
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "ambient-marker")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "ambient-marker")
    monkeypatch.setenv("AWS_PROFILE", "unapproved")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
    token = "opaque+/%="
    prefix = "equipment/é &/"
    key = prefix + "data # ?%.jsonl"
    bucket = "synthetic-fixture"
    query = ObjectQuery(bucket, prefix, limit=2)

    def rejected(handler, state):
        respond(handler, 403, length=0, body=b"")

    with listen(tls_material, rejected) as (other, outside):

        def reply(handler, state):
            if case == "redirect":
                respond(
                    handler, 301, length=0, body=b"", Location=other, x_amz_bucket_region="other"
                )
                return
            if case == "stall":
                state.release.wait(5)
                return
            params = parse_qs(urlsplit(handler.path).query)
            continuation = params.get("continuation-token")
            truncated = continuation is None
            continuation_xml = (
                "<NextContinuationToken>opaque+/%=</NextContinuationToken>" if truncated else ""
            )
            xml = (
                '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
                f"<Name>{bucket}</Name><EncodingType>url</EncodingType>"
                f"<IsTruncated>{str(truncated).lower()}</IsTruncated>{continuation_xml}"
                f"<CommonPrefixes><Prefix>{quote(prefix + 'nested/', safe='')}</Prefix>"
                "</CommonPrefixes>"
                f"<Contents><Key>{quote(key, safe='')}</Key>"
                "<LastModified>2026-12-01T00:00:00Z</LastModified>"
                "<ETag>&quot;opaque-3&quot;</ETag><Size>12</Size></Contents></ListBucketResult>"
            ).encode()
            respond(handler, length=len(xml), body=xml, Content_Type="application/xml")

        with listen(tls_material, reply) as (url, observed):
            config = replace(
                connection,
                endpoint_url=url,
                ca_file=tls_material[0] if case != "wrong-ca" else None,
            )
            provider = S3MetadataProvider(
                {config.reference: config}, NativeRuntime(timeout=1.5 if case == "stall" else 5)
            )
            if case != "listing":
                with pytest.raises(DiscoveryTimeout if case == "stall" else DiscoveryFailed):
                    provider.fetch(config.reference, query, None, lambda: False)
                assert len(observed.requests) == (0 if case == "wrong-ca" else 1)
            else:
                first = provider.fetch(config.reference, query, None, lambda: False)
                assert [item.key for item in first.objects] == [key]
                assert first.objects[0].etag == '"opaque-3"'
                assert first.prefixes == (prefix + "nested/",)
                assert first.next_cursor == token
                later = provider.fetch(config.reference, query, first.next_cursor, lambda: False)
                assert later.next_cursor is None
                assert observed.headers == {"approved_key": True, "approved_token": True}
                assert [request[0] for request in observed.requests] == ["GET", "GET"]
                for index, (_, target, _) in enumerate(observed.requests):
                    parsed = urlsplit(target)
                    assert parsed.path.rstrip("/") == "/" + bucket
                    params = parse_qs(parsed.query)
                    assert params["list-type"] == ["2"] and params["max-keys"] == ["2"]
                    assert params["prefix"] == [prefix] and params["delimiter"] == ["/"]
                    assert params.get("continuation-token") == ([token] if index else None)
        assert not outside.requests


@pytest.mark.parametrize("provider", ["databricks", "oracle", "s3"])
def test_opt_in_live_native_discovery(provider):
    """Read approved synthetic metadata through the production service and dedicated identity."""
    import os

    from bootstrap.catalog_wiring import build_catalog, build_native_catalog
    from bootstrap.ingestion_enrollment import private_mapping
    from src.domain.ingestion.models import identifier
    from src.domain.ml import Actor

    name = f"DIE_LIVE_{provider.upper()}_DISCOVERY"
    path = os.environ.get(name)
    if not path:
        pytest.skip(f"{name} private synthetic fixture not enrolled")
    data = private_mapping(Path(path))
    required = {"tenant_id", "actor_id", "connection_ref"}
    fields = {
        "databricks": {"catalog", "schema", "table", "column", "name_prefix", "denied_table"},
        "oracle": {"owner", "table", "column", "name_prefix", "denied_table"},
        "s3": {"bucket", "prefix", "key", "second_key", "name_prefix", "denied_key"},
    }
    assert set(data) == required | fields[provider]
    actor = Actor(
        identifier(data["tenant_id"]), identifier(data["actor_id"]), frozenset({"ml:catalog:read"})
    )
    connection_ref = identifier(data["connection_ref"])
    prefix = data["name_prefix"]

    if provider == "databricks":
        dbx = build_catalog()
        assert dbx is not None and connection_ref in dbx.connections(actor)
        parent = (data["catalog"], data["schema"])
        table, denied_table = data["table"], data["denied_table"]
        assert table.startswith(prefix) and "_" in prefix and denied_table != table
        browse = dbx.browse(actor, connection_ref, MetadataQuery("tables", parent, limit=100))
        assert any(item.name == table for item in browse.items)
        columns = dbx.browse(
            actor, connection_ref, MetadataQuery("columns", (*parent, table), limit=100)
        )
        assert any(item.name == data["column"] for item in columns.items)
        exact = dbx.verify_table(actor, connection_ref, (*parent, table))
        assert exact.status == "found" and exact.item is not None and exact.item.name == table
        search = dbx.search_tables(actor, connection_ref, parent, prefix, limit=100)
        assert any(item.name == table for item in search.items)
        assert all(
            item.name.startswith(prefix) and item.name != denied_table for item in search.items
        )
        with pytest.raises(Forbidden):
            dbx.verify_table(actor, connection_ref, (*parent, denied_table))
        return

    def cancelled() -> bool:
        return False

    catalog = build_native_catalog()
    assert catalog is not None
    if provider == "oracle":
        oracle = catalog.oracle
        assert oracle is not None and connection_ref in oracle.connections(actor)
        owner, table, denied_table = data["owner"], data["table"], data["denied_table"]
        assert table.startswith(prefix) and "_" in prefix and denied_table != table
        tables = oracle.browse(
            actor, connection_ref, OracleQuery("tables", owner, limit=100), cancelled
        )
        assert any(item.name == table for item in tables.items)
        columns = oracle.browse(
            actor, connection_ref, OracleQuery("columns", owner, table, limit=100), cancelled
        )
        assert any(item.name == data["column"] for item in columns.items)
        exact = oracle.verify_table(actor, connection_ref, owner, table, cancelled)
        assert exact.status == "found" and exact.item is not None and exact.item.name == table
        search = oracle.search_tables(actor, connection_ref, owner, prefix, cancelled, limit=100)
        assert any(item.name == table for item in search.items)
        assert all(
            item.name.startswith(prefix) and item.name != denied_table for item in search.items
        )
        with pytest.raises(Forbidden):
            oracle.verify_table(actor, connection_ref, owner, denied_table, cancelled)
        return

    s3 = catalog.s3
    bucket, directory = data["bucket"], data["prefix"]
    keys = {data["key"], data["second_key"]}
    assert len(keys) == 2 and all(key.startswith(directory + prefix) for key in keys)
    assert s3 is not None and connection_ref in s3.connections(actor)
    assert bucket in s3.buckets(actor, connection_ref)
    browse = s3.browse(
        actor, connection_ref, ObjectQuery(bucket, directory, limit=100), None, cancelled
    )
    observed = {item.key: item for item in browse.objects}
    assert keys <= observed.keys()
    for key in keys:
        result = s3.verify_object(actor, connection_ref, ObjectLookupQuery(bucket, key), cancelled)
        assert result.status == "found" and result.item == observed[key]
    query = ObjectSearchQuery(bucket, directory, prefix, limit=1)
    first = s3.search_objects(actor, connection_ref, query, None, cancelled)
    assert first.next_cursor is not None and len(first.objects) == 1
    second = s3.search_objects(actor, connection_ref, query, first.next_cursor, cancelled)
    assert second.next_cursor is None
    assert {item.key: item for item in (*first.objects, *second.objects)} == {
        key: observed[key] for key in keys
    }
    with pytest.raises(Forbidden):
        denied = ObjectLookupQuery(bucket, data["denied_key"])
        s3.verify_object(actor, connection_ref, denied, cancelled)


@pytest.mark.parametrize(
    "native_type,ingestion_type",
    [
        ("NUMBER", "number"),
        ("DATE", "date"),
        ("TIMESTAMP(6)", "timestamp"),
        ("TIMESTAMP(6) WITH TIME ZONE", None),
        ("TIMESTAMP(6) WITH LOCAL TIME ZONE", None),
        ("BLOB", None),
        ("INTERVAL DAY TO SECOND", None),
    ],
)
def test_oracle_column_ingestion_capability(native_type, ingestion_type):
    from src.infrastructure.catalog.oracle_metadata import _column

    column = _column(("MEASUREMENT", native_type, "Y"))
    assert column.native_type == native_type
    assert column.nullable is True
    assert column.supported is (ingestion_type is not None)
    assert column.ingestion_type == ingestion_type


@pytest.mark.parametrize("operation", ["exact", "marker", "search"])
def test_new_s3_queries_pinned_tls_wire(tls_material, connection, monkeypatch, operation):
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "ambient-marker")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "ambient-marker")
    monkeypatch.setenv("AWS_ENDPOINT_URL_S3", "https://unapproved.example.test")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:1")
    bucket, directory = "synthetic-fixture", "equipment/測試/"
    marker = directory + "trace_folder/"
    key = directory + "trace_+ %2F%25測試%.json"
    query = (
        ObjectSearchQuery(bucket, directory, "trace_", 2)
        if operation == "search"
        else ObjectLookupQuery(bucket, marker if operation == "marker" else key)
    )
    selected = marker if operation == "marker" else key
    private_token = "fixture+opaque/%="

    def reply(handler, state):
        params = parse_qs(urlsplit(handler.path).query)
        more = operation == "search" and "continuation-token" not in params
        cursor = f"<NextContinuationToken>{private_token}</NextContinuationToken>" if more else ""
        virtual = (
            f"<CommonPrefixes><Prefix>{quote(marker, safe='')}</Prefix></CommonPrefixes>"
            if operation == "search"
            else ""
        )
        xml = (
            '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'
            f"<Name>{bucket}</Name><EncodingType>url</EncodingType>"
            f"<Prefix>{quote(listing_prefix(query), safe='')}</Prefix><Delimiter>%2F</Delimiter>"
            f"<IsTruncated>{str(more).lower()}</IsTruncated>{cursor}{virtual}"
            f"<Contents><Key>{quote(selected, safe='')}</Key><Size>14</Size>"
            "<LastModified>2026-12-01T00:00:00Z</LastModified>"
            "<ETag>&quot;opaque-3&quot;</ETag></Contents></ListBucketResult>"
        ).encode()
        respond(handler, length=len(xml), body=xml, Content_Type="application/xml")

    with listen(tls_material, reply) as (url, observed):
        config = replace(connection, endpoint_url=url, ca_file=tls_material[0])
        provider = S3MetadataProvider({config.reference: config}, NativeRuntime(timeout=7))
        first = provider.fetch(config.reference, query, None, lambda: False)
        assert tuple(o.key for o in first.objects) == (selected,)
        assert first.objects[0].etag == '"opaque-3"'
        if operation == "search":
            assert first.prefixes == (marker,) and first.next_cursor == private_token
            final = provider.fetch(config.reference, query, first.next_cursor, lambda: False)
            assert final.next_cursor is None
        else:
            assert first.prefixes == () and first.next_cursor is None
        assert observed.headers == {"approved_key": True, "approved_token": True}
        assert len(observed.requests) == (2 if operation == "search" else 1)
        for index, (method, path, _) in enumerate(observed.requests):
            parsed = urlsplit(path)
            assert method == "GET" and parsed.path == "/" + bucket
            assert parse_qs(parsed.query) == {
                "list-type": ["2"],
                "prefix": [listing_prefix(query)],
                "max-keys": ["2"],
                "delimiter": ["/"],
                "encoding-type": ["url"],
                **({"continuation-token": [private_token]} if index else {}),
            }


@pytest.mark.parametrize("kind", ["exact", "search"])
def test_guard_bucket_root_for_virtual_host_and_operation_specific_query(connection, kind):
    config = replace(
        connection, endpoint_url="https://objects.example.test", addressing_style="virtual"
    )
    query = (
        ObjectLookupQuery("sample-data", "equipment/trace%2F+.parquet")
        if kind == "exact"
        else ObjectSearchQuery("sample-data", "equipment/", "trace%2F+", 2)
    )
    args = {
        "list-type": "2",
        "prefix": listing_prefix(query),
        "max-keys": "2",
        "delimiter": "/",
        "encoding-type": "url",
    }
    base = "https://sample-data.objects.example.test/"
    url = base + "?" + urlencode(args)
    _target(SimpleNamespace(method="GET", url=url), config, query, None)
    for method, target in (
        ("HEAD", url),
        ("GET", url.replace("https:", "http:")),
        ("GET", url.replace("sample-data.", "another-bucket.")),
        ("GET", base + "object?" + urlencode(args)),
        ("GET", url + "&prefix=duplicate"),
        ("GET", url + "&versions="),
        ("GET", url + "#fragment"),
        ("GET", base + "?" + urlencode(args | {"prefix": "equipment/"})),
    ):
        with pytest.raises(DiscoveryFailed, match="approved listing scope"):
            _target(SimpleNamespace(method=method, url=target), config, query, None)
    token = "controlled-private"
    request = SimpleNamespace(method="GET", url=url + "&continuation-token=" + token)
    if kind == "exact":
        with pytest.raises(DiscoveryFailed, match="approved listing scope"):
            _target(request, config, query, token)
    else:
        _target(request, config, query, token)


@pytest.mark.parametrize(
    "update",
    [
        {"IsTruncated": True},
        {"IsTruncated": True, "NextContinuationToken": ""},
        {"IsTruncated": True, "NextContinuationToken": "x" * 4097},
        {"IsTruncated": False, "NextContinuationToken": "contradictory"},
        {"EncodingType": "invalid"},
        {"Name": "foreign-bucket"},
        {"Contents": [{"Key": "equipment/trace%ZZ", "Size": 3}]},
        {"Contents": [{"Key": "equipment/trace", "Size": -1}]},
        {"CommonPrefixes": [{"Prefix": "equipment/trace"}]},
        {"Contents": [{"Key": "equipment/trace", "Size": 1}] * 2},
    ],
)
def test_new_search_malformed_listing_is_rejected(update):
    query = ObjectSearchQuery("sample-data", "equipment/", "trace")
    with pytest.raises(ValueError):
        _listing({"IsTruncated": False, "EncodingType": "url"} | update, query)


@pytest.mark.parametrize("failure", ["oversized", "redirect", "timeout", "wrong-ca"])
def test_new_query_transport_rejects_bad_responses(tls_material, connection, failure):
    query = ObjectLookupQuery("sample-data", "equipment/measurements.parquet")

    def reply(handler, state):
        if failure == "timeout":
            state.release.wait(8)
            return
        if failure == "oversized":
            body = b"X" * (256 * 1024 + 1)
            respond(handler, length=len(body), body=body)
            return
        respond(
            handler,
            status=301,
            length=0,
            body=b"",
            Location="https://unapproved.example.test/",
        )

    with listen(tls_material, reply) as (url, observed):
        config = replace(
            connection, endpoint_url=url, ca_file=tls_material[0] if failure != "wrong-ca" else None
        )
        runtime = NativeRuntime(timeout=2 if failure == "timeout" else 7, capacity=1)
        provider = S3MetadataProvider({config.reference: config}, runtime)
        expected = DiscoveryTimeout if failure == "timeout" else DiscoveryFailed
        with pytest.raises(expected) as error:
            provider.fetch(config.reference, query, None, lambda: False)
        assert "unapproved" not in str(error.value)
        assert len(observed.requests) == (0 if failure == "wrong-ca" else 1)


def test_new_search_rejects_ambiguous_bare_plus_on_tls_wire(tls_material, connection):
    query = ObjectSearchQuery("synthetic-fixture", "equipment/", "trace")

    def reply(handler, state):
        # A form-style encoder uses a bare plus for the space in "trace file".
        # There is no declared encoding convention that distinguishes it from a plus key.
        xml = (
            b"<ListBucketResult><Name>synthetic-fixture</Name><EncodingType>url</EncodingType>"
            b"<IsTruncated>false</IsTruncated><Prefix>equipment/trace</Prefix>"
            b"<Contents><Key>equipment/trace+file</Key><Size>5</Size></Contents>"
            b"</ListBucketResult>"
        )
        respond(handler, length=len(xml), body=xml, Content_Type="application/xml")

    with listen(tls_material, reply) as (url, requests):
        config = replace(connection, endpoint_url=url, ca_file=tls_material[0])
        provider = S3MetadataProvider({config.reference: config}, NativeRuntime(timeout=7))
        with pytest.raises(DiscoveryFailed) as error:
            provider.fetch(config.reference, query, None, lambda: False)
        assert "trace+file" not in str(error.value)
        assert len(requests.requests) == 1
