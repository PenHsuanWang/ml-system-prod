"""Bounded S3 ListObjectsV2 metadata with an explicit TLS and signed-send boundary."""

import os
import re
from collections.abc import Callable, Mapping
from contextlib import ExitStack, suppress
from dataclasses import asdict
from datetime import datetime
from functools import partial
from typing import Any
from urllib.parse import parse_qsl, unquote, urlsplit

from src.domain.catalog.models import DiscoveryFailed
from src.domain.catalog.native import (
    ObjectListingQuery,
    ObjectLookupQuery,
    ObjectMetadata,
    ObjectPage,
    ObjectQuery,
    ObjectSearchQuery,
    listing_prefix,
    object_key,
)
from src.infrastructure.catalog.native_runtime import (
    MAX_RESPONSE_BYTES,
    NativeRuntime,
    read_credential,
    remaining,
)
from src.infrastructure.ingestion.adapters.s3.contract import ConnectionConfig
from src.infrastructure.ingestion.storage.raw_snapshot_writer import relative_file_fd


def _target(
    request: Any,
    connection: ConnectionConfig,
    query: ObjectListingQuery,
    token: str | None,
) -> None:
    origin = urlsplit(connection.endpoint_url)
    url = urlsplit(request.url)
    virtual = connection.addressing_style == "virtual"
    host = f"{query.bucket}.{origin.netloc}" if virtual else origin.netloc
    path = f"/{query.bucket}"
    paths = ("/",) if virtual else (path, path + "/")
    expected = [
        ("list-type", "2"),
        ("prefix", listing_prefix(query)),
        ("max-keys", str(query.limit)),
        ("delimiter", "/"),
        ("encoding-type", "url"),
    ]
    if token is not None:
        expected.append(("continuation-token", token))
    params = parse_qsl(url.query, keep_blank_values=True, strict_parsing=True, errors="strict")
    if (
        request.method != "GET"
        or url.scheme != "https"
        or url.netloc != host
        or url.path not in paths
        or isinstance(query, ObjectLookupQuery)
        and token is not None
        or url.fragment
        or sorted(params) != sorted(expected)
    ):
        raise DiscoveryFailed("SDK request would leave the approved listing scope")


def _listing(data: dict[str, Any], query: ObjectListingQuery) -> ObjectPage:
    strict_encoding = not isinstance(query, ObjectQuery)

    def decode(value: str) -> str:
        # Some compatible servers use form-style spaces. With URL encoding,
        # a bare plus cannot establish which exact object was listed.
        if strict_encoding and ("+" in value or re.search(r"%(?![0-9a-fA-F]{2})", value)):
            raise ValueError
        return unquote(value, errors="strict")

    if strict_encoding and (
        data.get("EncodingType") != "url"
        or data.get("Name", query.bucket) != query.bucket
        or ("Prefix" in data and decode(data["Prefix"]) != listing_prefix(query))
        or data.get("Delimiter", "/") not in ("/", "%2F", "%2f")
    ):
        raise ValueError
    prefixes, objects = data.get("CommonPrefixes", []), data.get("Contents", [])
    if (
        not isinstance(prefixes, list)
        or not isinstance(objects, list)
        or len(prefixes) + len(objects) > query.limit
    ):
        raise ValueError
    entries = []
    for item in objects:
        key = object_key(decode(item["Key"]))
        size, modified, etag = item.get("Size"), item.get("LastModified"), item.get("ETag")
        if (
            type(size) is not int
            or not 0 <= size <= 2**63 - 1
            or modified is not None
            and not isinstance(modified, datetime)
            or etag is not None
            and (not isinstance(etag, str) or len(etag) > 1024)
        ):
            raise ValueError
        entries.append(ObjectMetadata(key, size, modified.isoformat() if modified else None, etag))
    names = tuple(object_key(decode(item["Prefix"]), prefix=True) for item in prefixes)
    if any(not name or not name.endswith("/") for name in names):
        raise ValueError
    if isinstance(query, ObjectSearchQuery) and (
        len(set(names)) != len(names) or len({item.key for item in entries}) != len(entries)
    ):
        raise ValueError
    token, truncated = data.get("NextContinuationToken"), data.get("IsTruncated")
    if truncated is True:
        if not isinstance(token, str) or not 0 < len(token.encode()) <= 4096:
            raise ValueError
    elif truncated is not False or token is not None:
        raise ValueError
    return ObjectPage(names, tuple(entries), token)


def fetch_metadata(
    connection: ConnectionConfig,
    query: ObjectListingQuery,
    token: str | None,
    deadline: float,
) -> dict[str, Any]:
    if isinstance(query, ObjectLookupQuery) and token is not None:
        raise DiscoveryFailed("Object lookup does not accept continuation")

    from boto3.session import Session  # type: ignore[import-not-found,import-untyped,unused-ignore]
    from botocore.config import Config  # type: ignore[import-not-found,import-untyped,unused-ignore]
    from botocore.session import Session as CoreSession  # type: ignore[import-not-found,import-untyped,unused-ignore]

    core = CoreSession()
    core.set_config_variable("config_file", os.devnull)
    core.set_config_variable("credentials_file", os.devnull)
    session = Session(
        botocore_session=core,
        region_name=connection.region,
        aws_access_key_id=read_credential(connection.access_key_id_file),
        aws_secret_access_key=read_credential(connection.secret_access_key_file),
        aws_session_token=read_credential(connection.session_token_file)
        if connection.session_token_file
        else None,
    )
    with ExitStack() as stack:
        verify: bool | str = True
        if connection.ca_file is not None:
            fd = stack.enter_context(
                relative_file_fd(connection.ca_file.parent, connection.ca_file.name)
            )
            if not 0 < os.fstat(fd).st_size <= 1024 * 1024:
                raise ValueError
            verify = f"/proc/self/fd/{fd}"
        client = session.client(
            "s3",
            endpoint_url=connection.endpoint_url,
            verify=verify,
            config=Config(
                signature_version="s3v4",
                ignore_configured_endpoint_urls=True,
                proxies={},
                connect_timeout=min(connection.connect_timeout, remaining(deadline)),
                read_timeout=min(connection.read_timeout, remaining(deadline)),
                retries={"total_max_attempts": 1, "mode": "standard"},
                s3={
                    "addressing_style": connection.addressing_style,
                    "use_accelerate_endpoint": False,
                },
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
            ),
        )
        stack.callback(client.close)
        transport = client._endpoint.http_session

        def send(request: Any, **_: Any) -> Any:
            _target(request, connection, query, token)
            remaining(deadline)
            # The pinned SDK otherwise buffers ListObjectsV2 and error responses before parsing.
            request.stream_output = True
            response = transport.send(request)
            try:
                if response.status_code != 200 or response.headers.get("content-encoding") not in (
                    None,
                    "identity",
                ):
                    raise DiscoveryFailed("S3 metadata transport rejected the response")
                raw = response.raw.read(MAX_RESPONSE_BYTES + 1, decode_content=False)
                remaining(deadline)
                if len(raw) > MAX_RESPONSE_BYTES:
                    raise ValueError
                response._content = raw
                return response
            finally:
                with suppress(OSError):
                    response.raw.close()

        client.meta.events.register_first("before-send.s3", send)
        params = {"ContinuationToken": token} if token is not None else {}
        data = client.list_objects_v2(
            Bucket=query.bucket,
            Prefix=listing_prefix(query),
            MaxKeys=query.limit,
            Delimiter="/",
            EncodingType="url",
            **params,
        )
        return asdict(_listing(data, query))


class S3MetadataProvider:
    def __init__(self, connections: Mapping[str, ConnectionConfig], runtime: NativeRuntime) -> None:
        self.connections, self.runtime = dict(connections), runtime

    def fetch(
        self,
        connection: str,
        query: ObjectListingQuery,
        token: str | None,
        cancelled: Callable[[], bool],
    ) -> ObjectPage:
        output = self.runtime.run(
            partial(fetch_metadata, self.connections[connection], query, token), cancelled
        )
        return ObjectPage(
            tuple(output["prefixes"]),
            tuple(ObjectMetadata(**item) for item in output["objects"]),
            output["next_cursor"],
        )
